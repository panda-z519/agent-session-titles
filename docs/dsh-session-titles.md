# DeepSeek Harness 会话标题兼容方案

> 结论先行：**不要给 DSH 做 Codex/Claude 式生命周期钩子**。DSH 已经有原生会话标题服务
> `ctx.sessionTitle`，正确做法是写一个 Host 插件，注册唯一的标题 provider，并提供一个
> `set_session_title` 工具让 Agent 在阶段变化时立即提交三段式标题。标题最终仍写入 DSH 自己的
> `session/title` 事件，UI、持久化、恢复、fork 全部复用 DSH 机制。
>
> 安装侧不要把 `dsh plugin` 或 bundle 当成唯一路径：桌面端的 `desktop` profile 由 Electron
> 独占，CLI 拒绝对它执行 `--dump-config`（`dsh plugin` 的 pnpm 转发仍可用）；provider 又只能
> 注册一个，bundle 的 patch 顺序并不可靠。**安装器默认**把插件复制到
> `~/.dsh/plugins/dsh-session-titles/`，在目标 profile 的 **用户 patch 层**
> `cordis.patch.yml` 里用一个受管块插入相对路径插件，并禁用内置标题 provider。用户 patch 层
> 永远最后应用，能同时解决“provider 唯一”和“桌面端不能跑 CLI”两个问题。
>
> 想让插件出现在插件页（可开关、可配、可卸载）时，改用 **bundle 安装**：删掉受管块，把插件
> 作为 `link:` 依赖装进 profile，并把 `dsh-session-titles` 放 `dsh.profile.bundles` 末尾。
> 两种方式不能并用，详见 §7.5 与 §11.4。

> **状态：v0.7.0 已按本方案实现。** 插件在 `plugins/dsh-session-titles/`，安装器支持
> `--dsh` / `--dsh-profile` / `--all` / `--remove-dsh`，测试见 `tests/dsh-*.test.cjs`。
> 已在临时 `$DSH_HOME` 中完成安装、`--dump-config`、实际 boot 与注册诊断；真实桌面端需重启后
> 由用户确认侧边栏行为。

本文基于本机实测的 **DSH 0.2.1-rc.3**（桌面端）与 `dsh` CLI 0.2.1-rc.2 编写；bundle 安装路径
在 **0.2.1-rc.5** 上复测（见 §11.4）。关键结论都在第 1 节给出证据。

## 关键决策

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 集成方式 | Host 插件，不做生命周期钩子 | DSH 没有 Codex/Claude 式钩子；有 `ctx.sessionTitle` |
| 标题生成 | Agent 工具 + 确定性 provider | 回合内即时更新，零额外 LLM 调用 |
| 段锁存储 | 从 `session/title` 事件推导 | fork/resume/重启都能重建，无旁路状态 |
| 安装方式 | 安装器用用户 patch 层 + 相对路径插件；可选 bundle 安装（插件页可见） | 前者绕开桌面端 CLI 限制和 bundle 顺序问题，后者换来插件页可管理 |
| 长度预算 | 默认 80 字节，按段裁剪 | 与 DSH 默认 `maxTitleBytes` 对齐 |
| 内置 provider | 用户 patch 层禁用 | 服务只允许一个 provider |

## 目录

1. [实测：DSH 现在怎样给会话命名](#1-实测dsh-现在怎样给会话命名)
2. [现有项目与 DSH 的差异](#2-现有项目与-dsh-的差异)
3. [方案对比](#3-方案对比)
4. [推荐架构](#4-推荐架构)
5. [标题模型](#5-标题模型)
6. [插件实现细节](#6-插件实现细节)
7. [安装器](#7-安装器)
8. [验证清单](#8-验证清单)
9. [风险与缓解](#9-风险与缓解)
10. [落地清单](#10-落地清单)
11. [附录：实测证据](#11-附录实测证据)

---

## 1. 实测：DSH 现在怎样给会话命名

### 1.1 标题是 Session 日志里的一个事件，不是文件

DSH 的标题由 `@deepseek-ai/dsh-session-title` 服务管理。标题的唯一事实来源是 Session 日志中的
`session/title` 事件：

```json
{
  "type": "session/title",
  "seq": 18,
  "time": 1793005592507,
  "data": {
    "title": "这个项目需要兼容当前软件 dee",
    "messageSeqs": [12],
    "source": { "kind": "fallback" }
  }
}
```

- `source.kind` 只有三种：`fallback`、`provider`、`user`。
- `user` 只由显式改名产生（UI 双击改名 / `SessionCommandController.rename`），并且会
  **pin 住标题**：之后的用户消息不再触发自动生成。
- `provider` 是自动标题 provider 写入的；`fallback` 是内置的“首条消息前 N 个词”兜底。
- 标题事件是 **log-only**，不进入模型上下文，只投影给 UI 列表。

会话文件在：

```text
~/.dsh/sessions/<编码后的工作目录>/session-<uuid>/session.v4.jsonl.zstd
```

### 1.2 服务只允许一个 provider

`SessionTitleService.register(provider)` 的语义是“注册唯一的可选标题 provider”。已经有 provider
时再注册会直接抛错：

```js
if (this.registration !== undefined && !this.registration.closing) {
  throw new Error(`session-title provider "..." is already registered`);
}
```

provider 接口很小：

```ts
interface SessionTitleProvider {
  id: SessionTitleProviderId;
  automatic: 'first-prompt' | 'all-prompts';
  generate(request: {
    session: Session;
    messages: readonly SessionTitleUserMessage[];
    route?: SessionTitleModelIdentity;
    currentTitle?: SessionTitleSnapshot;
    signal: AbortSignal;
  }): Promise<{
    title: string;
    messageSeqs: readonly SessionSeq[];
    model?: SessionTitleModelIdentity;
  }>;
}
```

这决定了：**我们的插件必须是当前 profile 里唯一的标题 provider**，否则要么注册失败，要么被
别的 provider 抢先。

### 1.3 自动生成只发生在“用户消息边界”，不能直接感知回合内的阶段变化

服务监听 `session/event` 的 `user/message`，按 provider 的 `automatic` 模式调度：

- `first-prompt`：只在根会话第一条用户消息、且当前没有标题时调度一次；
- `all-prompts`：每条用户消息都调度。

它 **不会**在 `tool/result`、`assistant/message`、`step/end` 时自动跑 provider。所以如果只做
LLM provider，标题只能反映“用户又说了什么”，不能反映“Agent 当前做到哪一步”。这正是本项目
三段式标题里“当前进展”最需要的信号。

### 1.4 用户改名会 pin，`refresh()` 是官方的解除 pin 入口

`rename(session, title)` 会：

1. 归一化标题；
2. `supersede` 掉正在跑的自动生成；
3. 追加 `source: { kind: 'user' }` 的 `session/title`；
4. 之后 `onUserMessage` 看到 `source.kind === 'user'` 就直接 return。

但 `refresh(session)` 的文档明确写着它是“deliberate unpin”：显式重跑 provider，并用
`source: provider` 覆盖当前标题。因此“用户手动改一段、其余段继续自动更新”是可以实现的：
插件在合适的时机调用 `refresh()`，provider 返回合并后的标题即可。

### 1.5 标题默认上限是 80 字节（可由 profile 配置覆盖）

`dsh-base` 的默认配置：

```yaml
- id: session-title
  name: '@deepseek-ai/dsh-session-title'
  config:
    fallbackMaxWords: 5
    fallbackMaxBytes: 40
    maxTitleBytes: 80
```

`normalizeSessionTitle()` 会去掉控制字符、折叠空白，并按 UTF-8 字节安全截断。中文一个字 3 字节，
`｜` 也是 3 字节；80 字节约等于 26 个中文字符，三段式标题需要认真做预算（见第 5.4 节）。

### 1.6 当前桌面 profile 实际启用了“随对话更新”的 LLM provider

桌面 profile 的 bundle 列表包含：

```text
@deepseek-ai/dsh-experimental-session-titles-bundle
```

它的 patch 是：

```yaml
- id: session-title-llm
  disabled: true

- insert:
    - id: optional-session-title-all-prompts
      name: '@deepseek-ai/dsh-session-title-all-prompts-llm'
      config:
        targetWords: 5
        targetCjkCharacters: 10
        maxInputBytes: 4096
        maxOutputTokens: 64
        timeoutMs: 60000
```

也就是说，桌面端默认的标题链路是：**fallback 先出现 → all-prompts LLM 异步生成 → 用 LLM 标题
覆盖 fallback**。本会话实测就停在 fallback：

```text
seq 18  session/title            "这个项目需要兼容当前软件 dee"  source=fallback
seq 19  session/title-llm-request provider=session-title-all-prompts-llm
```

`fallbackMaxBytes: 40` 把“这个项目需要兼容当前软件 deepseek harness 的会话命名”截成了
“这个项目需要兼容当前软件 dee”，既不是完整语义，也不是三段式。这说明：

- DSH 原生标题在 LLM 调用慢/失败时会长期停留在难看的 fallback；
- 三段式标题不能依赖这条 LLM 链路；
- 我们的 provider 应该是 **确定性、零 LLM 延迟** 的，Agent 用工具提交内容。

### 1.7 可用的扩展点

| 需求 | DSH 扩展点 | 说明 |
| --- | --- | --- |
| 自动标题 | `ctx.sessionTitle.register(provider)` | 只能注册一个 |
| 立即刷新 | `ctx.sessionTitle.refresh(session)` | 官方解除 user pin |
| 读取当前标题 | `ctx.sessionTitle.get(session)` | 返回 `{title, source, eventSeq, ...}` |
| Agent 提交标题 | `ctx.tools.register(definition)` | 工具调用会进入日志 |
| 注入标题规则 | `ctx.systemPrompt.section({name, order, text})` | 每次请求都在系统提示里 |
| 从日志推导段锁 | `session.snapshotEvents()` 或 `ctx.sessionProjections` | 标题事件可重放 |
| 手动改名检测 | `session/title` 的 `source.kind === 'user'` | 与 provider 标题对比 |
| UI 展示 | 已有 `title` projection | 不需要改前端 |

### 1.8 两个硬约束

1. **provider 唯一**：内置 `session-title-llm` 或实验性 all-prompts provider 只要还在，就会和我们
   抢注册。
2. **桌面 profile 不能走 CLI**：`dsh --profile desktop ...` 和
   `dsh plugin --profile desktop ...` 都会报
   `profile "desktop" is managed exclusively by the Electron application`。

---

## 2. 现有项目与 DSH 的差异

| 现有 Codex / Claude 机制 | DSH 对应机制 | 兼容结论 |
| --- | --- | --- |
| 生命周期钩子（SessionStart / UserPromptSubmit / PostToolUse / Stop） | Cordis 插件 + `session/event` 监听 | 不能照搬钩子，改成插件 |
| Agent 写标题文件，钩子读文件并同步 | Agent 调 `set_session_title` 工具 | 语义一致，通道换成工具 |
| 钩子直接改 SQLite / 调桌面端改名工具 | `ctx.sessionTitle.refresh()` → provider 提交 | 由 DSH 服务统一写入 |
| 插件自己的 `state.json` 保存段锁 | 从 `session/title` 事件历史推导 | 不建旁路状态文件 |
| 手动改名检测：比较“上次应用标题” | 比较最近一次非 user 标题与当前 user 标题 | 可直接推导 |
| 首轮自动名覆盖：下一次消息恢复 | `refresh()` 重新发 provider 标题 | 原生支持 |
| 状态词、三段式、语言配置 | 插件 Config / 用户 patch | 保留本项目规则 |
| 无项目会话不把 cwd 当项目名 | DSH 标题本来就不带 cwd | 不需要额外处理 |
| 工作树前缀 | DSH 没有这个概念 | 不需要处理 |

关键差异只有一个：**DSH 的标题服务是“日志 + 单一 provider”，不是“多钩子自由写库”**。因此本项目
在 DSH 上要收敛成一个 provider + 一个工具，而不是把 Codex 钩子的逻辑原样搬过来。

---

## 3. 方案对比

### 方案 A：Agent 工具 + 确定性 provider（推荐）

- 插件注册唯一 provider；
- provider 不调用 LLM，只返回“工具写入的待提交标题”或三段式兜底；
- Agent 在理解需求后、阶段变化时调用 `set_session_title`；
- 工具合并段锁后调用 `refresh()`，provider 立即提交。

优点：

- 保留本项目最重要的语义：**Agent 知道阶段，标题在回合内即时更新**；
- 零额外 LLM 调用、零等待，不受主模型请求队列影响；
- 段锁、状态词校验、语言、80 字节预算全部在插件内确定性完成；
- 标题仍走 DSH 原生事件，UI/持久化/恢复/fork 全部兼容。

缺点：

- 依赖 Agent 按提示调用工具；不调用时只剩三段式兜底；
- 工具和系统提示段会占用少量上下文。

### 方案 B：三段式 LLM provider（不推荐作为主方案）

把 `dsh-session-title-all-prompts-llm` 的 prompt 改成三段式，让 LLM 每次用户消息后生成标题。

- 优点：不依赖 Agent 调工具，DSH 原生节奏。
- 缺点：额外 LLM 调用；只在用户消息边界触发；标题反映“用户说了什么”而不是“Agent 做到哪”；
  用户改名 pin 后需要额外逻辑解除；LLM 慢/失败时仍是 fallback；段锁很难可靠推断。

### 方案 C：工具直接 append `session/title`（不推荐）

工具自己 `session.append('session/title', ...)`，绕过服务。

- 优点：实现最短。
- 缺点：绕过 `maxTitleBytes` 归一化与 provider 生命周期；与内置 provider 竞争；未来服务语义变化
  时容易写出非法事件。只适合作为 provider 注册失败时的降级，不适合主路径。

### 方案 D：只注入提示词，让模型用现有 UI 改名（不可行）

DSH 没有让模型直接调用 `sessionTitle.rename` 的通用工具；`rename` 还会把标题 pin 成 user，
不适合自动维护。

### 结论

**选 A。** 如果后续发现 Agent 调用率不够，再加一个可选的“回合结束 LLM 兜底”（方案 B 的窄化版），
但默认不开启。

---

## 4. 推荐架构

### 4.1 总体结构

```text
~/.dsh/
├── plugins/
│   └── dsh-session-titles/          # 安装器复制到这里，稳定路径
│       ├── package.json             # "type": "module"
│       ├── lib/
│       │   ├── index.js             # 入口：provider、工具、提示段、监听器
│       │   ├── title.js             # 纯函数：解析/格式化/合并/预算
│       │   └── messages.js          # 中英文文案
│       ├── locale/{zh,en}.json      # 可选 bundle 的展示元数据
│       └── icon.svg
└── profiles/
    └── <profile>/
        └── cordis.patch.yml         # 用户 patch 层：受管块
```

用户 patch 层的受管块：

```yaml
# >>> agent-session-titles (managed) >>>
# 由 agent-session-titles 安装器维护；重装整块替换，卸载整块删除。
- id: session-title-llm
  disabled: true

- id: optional-session-title-all-prompts
  disabled: true

- insert:
    - id: agent-session-titles
      name: "../../plugins/dsh-session-titles/lib/index.js"
      config:
        language: zh
# <<< agent-session-titles (managed) <<<
```

三个要点：

1. **用户 patch 层最后应用**，所以禁用内置 provider 不受 bundle 顺序影响。
2. **`name` 用相对路径**，loader 会解析成 `file:///.../lib/index.js` 并直接 import，不需要
   pnpm、不需要 `dsh.profile.bundles`、不需要动 profile 的 `package.json`。
3. **`desktop` profile 也能用**：只改用户 patch 文件，不运行 `dsh plugin`，绕开 Electron 独占
   （实测只有 `--dump-config` 被拒绝，`dsh plugin` 的 pnpm 转发是通的）。

`optional-session-title-all-prompts` 在未启用实验性 bundle 的 profile 里不存在，loader 会打印
`patch: entry "..." not found` 并跳过；这是无害警告，安装器的校验应容忍它。

### 4.2 为什么安装器默认不用 bundle

bundle 适合发布到插件市场，但作为“安装器自动安装”的默认路径有三个问题：

- `dsh plugin` 在桌面端比 CLI 路径更受限（`--dump-config` 被拒绝，pnpm 转发可用但会改
  `package.json` 和 lockfile，安装器不想动这些）；
- bundle 的 patch 只能按 `dsh.profile.bundles` 顺序应用，而用户 bundle 和官方可选 bundle 的先后
  并不稳定；如果实验性 all-prompts bundle 排在后面，它会重新插入 provider；
- 禁用另一个 bundle 的 row 属于“跨 bundle 覆盖”，放在用户 patch 层才是语义正确的位置。

而 bundle 有一个安装器路径给不了的好处：**它出现在插件页**。插件页按 profile 的依赖记录
（`dependencies` + `dsh.profile.bundles`）枚举已安装组合包，patch 层里的外来行不在其中，所以受管
块安装永远看不到卡片。因此：

- **安装器主路径**：用户 patch 层 + 相对路径插件（默认，最省事）。
- **可选安装路径**：同一份插件打成 bundle（`dsh.bundle.patch`），装成 profile 的组合包，换来
  插件页的开关/配置/卸载；代价是要删受管块、加依赖、把包名放到 `dsh.profile.bundles` 末尾，
  并且两条路径**不能同时用**。步骤与实测见 §7.5、§11.4。

### 4.3 插件入口

```js
export const name = 'agent-session-titles';
export const inject = ['sessionTitle', 'tools', 'systemPrompt'];

export function apply(ctx, config) {
  const settings = resolveSettings(config);        // language / maxTitleBytes
  const provider = registerProvider(ctx, settings);
  if (!provider) return;                           // 已被别的 provider 占用，降级
  registerTool(ctx, settings, provider);
  registerInstructions(ctx, settings);
  registerUserMessageWatcher(ctx, settings, provider);
}
```

不 import 任何 `@deepseek-ai/*` 包，只用 `ctx` 上的服务和 Node 内置模块。这样相对路径直接加载时
不需要安装依赖，也不会和宿主版本耦合。

---

## 5. 标题模型

### 5.1 格式

```text
状态｜会话摘要｜当前进展
Building | Session summary | Current progress
```

- DSH 的中间段是**整个会话的简短摘要**，不是只复述首条需求；Codex/Claude 的中间段仍是初始需求。
- 内部锁键沿用 `initial_request`（兼容旧事件与旧代码），用户可见文案叫“会话摘要”。

- 中文分隔符：`｜`（全角，3 字节）
- 英文分隔符：` | `（前后空格，3 字节）
- 状态词沿用现有项目的列表：
  - 中文：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置
  - 英文：Chatting、Scoping、Planning、Building、Testing、Fixing、Awaiting confirmation、
    Completed、Paused
- 标题只有三段，不加工作树前缀、不加目录名、不加项目名。

### 5.2 段锁

段锁不写旁路状态文件，直接从 `session/title` 事件历史推导：

```js
state = {
  lastAuto: string | null,     // 最近一次 fallback/provider 标题
  locks: ('status' | 'initial_request' | 'progress')[],
  whole: boolean,              // 用户把标题改成了无法拆分的自由格式
}
```

折叠规则：

| 事件 | 处理 |
| --- | --- |
| `source.kind === 'provider'/'fallback'` | `lastAuto = title` |
| `source.kind === 'user'` 且当前标题可解析、`whole` 为 true | 当作新基线：`lastAuto = title`，`locks` 清空，`whole = false` |
| `source.kind === 'user'` 且当前标题可解析、`lastAuto` 可解析且语言相同 | 逐段比较，不同的段加入 `locks` |
| `source.kind === 'user'` 且当前标题可解析、`lastAuto` 不可解析或语言不同 | 把当前标题当作新基线，`locks` 清空 |
| `source.kind === 'user'` 且当前标题不可解析 | `whole = true`，保留整条标题 |

这正好对应现有 README 的规则：

- 手动改哪一段，就锁哪一段；
- 手动改过的状态词即使不在自动列表里也接受（状态段锁定后不再校验）；
- 无法可靠拆分或确认来源的名称整体保留；
- 再改回合法三段式后恢复自动更新（中间段继续锁定）。

**不需要** `~/.dsh/session-titles/<sessionId>.json`。fork、resume、重启都能从日志重放出同样的
段锁；插件内存里的折叠缓存只是加速，丢了也能重建。

### 5.3 中间段

“会话摘要”用 **4–12 字总结整个会话的主题/目标**，不是只复述首条需求：

- provider 兜底用 `summarizeConversation()`：对每条用户消息跑 `topicFromMessage()`，跳过纯路径
  和截断句，优先取第一个像主题的候选；
- 工具合并时，如果用户没有手动改过中间段，Agent 可以用 `summary` 更新摘要
  （`initial_request` 作为旧别名保留）；
- 用户手动改过中间段时，`locks` 包含 `initial_request`，保留手改值；
- provider 在 `refresh` 时如果发现中间段像截断整句或路径（`looksLikeBadTopic`）且未被用户锁定，
  会用 `summarizeConversation()` 自动修正；旧版本留下的标题在下一次消息时升级；
- 会话主题明显变化时 Agent 应更新摘要；不要每轮改写。

### 5.4 80 字节预算

默认 `maxTitleBytes: 80`。建议插件按 80 字节构造，避免服务端截断切掉整个“当前进展”段。

```text
80 - 状态字节 - 2 × 分隔符字节 = 中间段 + 末段预算
```

中文示例：

| 状态 | 状态字节 | 剩余预算 | 中间段 + 末段约 |
| --- | ---: | ---: | --- |
| 聊天 | 6 | 68 | 各约 11 个汉字 |
| 开发中 | 9 | 65 | 各约 10 个汉字 |
| 待确认 | 9 | 65 | 各约 10 个汉字 |

英文示例（` | ` 3 字节）：

| 状态 | 状态字节 | 剩余预算 | 中间段 + 末段约 |
| --- | ---: | ---: | --- |
| Chatting | 8 | 66 | 各约 33 个 ASCII 字符 |
| Building | 8 | 66 | 各约 33 个 ASCII 字符 |
| Awaiting confirmation | 21 | 53 | 各约 26 个 ASCII 字符 |

`fitTitle()` 的裁剪顺序：

1. 先裁 `progress`，直到总字节数 ≤ 80；
2. 还不够再裁中间段（会话摘要）；
3. 最后才裁 `status`（正常不会发生）；
4. 所有裁剪按 Unicode code point，不切断多字节字符。

如果用户确实需要更长的标题，可在用户 patch 里同时提高：

```yaml
- id: session-title
  config:
    fallbackMaxWords: 5
    fallbackMaxBytes: 40
    maxTitleBytes: 160
```

并让插件的 `maxTitleBytes` 配置保持一致。**默认不改核心 80 字节上限**，避免影响其他标题来源。

### 5.5 兜底标题

provider 在没有工具提交、也没有可继承标题时，生成：

```text
聊天｜<整个会话的简短摘要>｜刚开始
Chatting | <whole-session summary> | Starting
```

- 中间段用 `summarizeConversation()` 从**所有**用户消息提取主题，跳过纯路径和截断句，
  不是只取首条消息；
- 摘要里的 `｜` / ` | ` 会被替换成空格，避免把兜底标题拆成四段；
- 不读取 cwd、不冒充项目名；
- 这样即使 Agent 第一轮没调工具，侧边栏也有一个可读的三段式标题，而不是 40 字节的
  “这个项目需要兼容当前软件 dee”或一整条文件路径。

---

## 6. 插件实现细节

### 6.1 provider

```js
ctx.sessionTitle.register({
  id: 'agent-session-titles',
  automatic: 'first-prompt',
  async generate(request) {
    request.signal.throwIfAborted();

    const pending = pendingTitles.get(request.session);
    if (pending !== undefined) {
      pendingTitles.delete(request.session);
      return {
        title: pending,
        messageSeqs: request.messages.map((m) => m.seq),
      };
    }

    const current = request.currentTitle;
    if (current !== undefined) {
      // 用户 pin 的标题、我们自己的 provider 标题：原样保留，等待工具更新
      if (current.source.kind === 'user' ||
          (current.source.kind === 'provider' && current.source.provider === OUR_ID)) {
        return { title: current.title, messageSeqs: allSeqs(request) };
      }
      // 任何可解析的三段式标题都原样保留，避免覆盖已有结构
      if (parseTitle(current.title) !== null) {
        return { title: current.title, messageSeqs: allSeqs(request) };
      }
      // 原生 provider 的单行标题或 fallback：升级成三段式兜底
    }

    return {
      title: fallbackTitle(request, settings),
      messageSeqs: allSeqs(request),
    };
  },
});
```

- `automatic: 'first-prompt'`：只在首条消息触发一次，后续靠工具/监听器 `refresh()`，避免每次用户
  消息都白跑一次 provider。
- provider 不调用 LLM，`generate` 是同步计算 + 返回 Promise，延迟可忽略。
- 如果注册抛错（已有 provider），记录清晰警告并停止注册工具/提示段，不要崩溃整个 profile。

### 6.2 `set_session_title` 工具

Schema：

```json
{
  "name": "set_session_title",
  "description": "维护会话三段式标题：状态｜会话摘要｜当前进展。中间段用 4–12 字总结整个会话的主题/目标，不是只写首条需求；会话主题明显变化时更新。标题仍准确时不要调用。",
  "parameters": {
    "type": "object",
    "additionalProperties": false,
    "required": ["status", "progress"],
    "properties": {
      "status": {
        "type": "string",
        "description": "状态词：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置"
      },
      "progress": {
        "type": "string",
        "description": "当前进展，短句，不要包含分隔符"
      },
      "summary": {
        "type": "string",
        "description": "整个会话的简短总结（4–12 字）；首次调用时提供，主题明显变化时更新"
      },
      "initial_request": {
        "type": "string",
        "description": "旧字段，可省略；新调用请使用 summary"
      }
    }
  }
}
```

> 运行时仍接受 `initial_request` 作为 `summary` 的旧别名，避免旧版 Agent 调用失败。

执行流程：

```js
async execute(args, exec) {
  const session = exec.agent?.session;
  if (session === undefined) throw new Error('no live session');
  if (session.header.origin === 'subagent') {
    return { title: '', changed: false, note: 'subagent 不维护标题' };
  }

  return withSessionMutex(session, async () => {
    const state = foldTitleState(session);
    if (state.whole) {
      throw new Error(
        '当前标题是自由格式，已整体保留；要恢复自动维护，请先手动改成三段式。'
      );
    }

    const current = ctx.sessionTitle.get(session);
    const merged = mergeTitle({
      current,
      state,
      args,
      settings,
    });

    if (current !== undefined && merged.title === current.title) {
      return { ...merged, changed: false };
    }

    pendingTitles.set(session, merged.title);
    try {
      const accepted = await ctx.sessionTitle.refresh(session, exec.signal);
      return {
        title: accepted?.title ?? merged.title,
        ...merged,
        changed: true,
      };
    } finally {
      if (pendingTitles.get(session) === merged.title) pendingTitles.delete(session);
    }
  });
}
```

关键点：

- 工具不直接 `append`，统一走 `refresh()`，由 DSH 服务做归一化、字节截断、source 记录。
- 工具是串行化的（每会话一个 Promise 链），避免同一 step 里两个调用互相覆盖。
- 工具结果告诉模型最终标题、哪些段被锁、是否真的改变；模型不需要反复重试。
- 如果 `refresh()` 被服务 supersede，返回最后一次 accepted 标题即可。

### 6.3 系统提示段

```js
ctx.systemPrompt.section({
  name: 'agent-session-titles',
  order: ctx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY') + 1,
  text: [
    '## 会话标题',
    '本会话标题采用「状态｜会话摘要｜当前进展」三段式。',
    '- 状态从 聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置 中选择；闲聊/问答用「聊天」。',
    '- 中间段用 4–12 字总结整个会话在做什么；不要只写第一句需求，不要照抄用户原句，不要写成一句话，不要以「的/了/吗」结尾。',
    '- 示例：开发中｜DSH 会话标题总结｜实现 provider；测试｜登录页样式修复｜跑回归；聊天｜周会纪要｜整理要点。',
    '- 理解需求后调用 set_session_title；会话主题或阶段明显变化时更新摘要和进展。标题仍准确时不要调用。',
    '- 手动改过的段会被锁定；工具结果会说明保留了哪些段，按结果调整，不要反复覆盖。',
  ].join('\n'),
});
```

英文配置下换成对应文案。**不要使用 `{{变量}}`**：DSH 的 prompt 变量是严格插值的，未注册变量会
让整轮请求在 assemble 阶段失败（dsh-purge 已经踩过这个坑）。

系统提示段和工具 schema 都是静态的，标题更新只写 log-only 的 `session/title`，不会每轮改变
模型上下文前缀；对 KV cache 的影响限于一次性的 section/tool 增量。

### 6.4 用户消息监听

```js
ctx.on('session/event', (session, event) => {
  if (event.type !== 'user/message') return;
  if (event.data.source.kind !== 'user') return;      // 跳过 agent.inject / goal continuation
  if (session.header.origin === 'subagent') return;

  const current = ctx.sessionTitle.get(session);
  if (current === undefined) return;                  // 首条消息，交给 provider 调度

  const state = foldTitleState(session);
  if (state.whole) return;                            // 自由格式，保留

  const needsUnpin = current.source.kind === 'user';
  const needsUpgrade =
    current.source.kind === 'fallback' ||
    (current.source.kind === 'provider' && current.source.provider !== OUR_ID);

  if (needsUnpin || needsUpgrade) scheduleRefresh(session);
});
```

`scheduleRefresh` 做 0ms/微任务防抖，并 catch 错误只记日志，避免影响用户消息本身。防抖 timer 存在
`Map<sessionId, timer>` 里，插件卸载时统一清理。

### 6.5 段锁折叠

```js
function foldTitleState(session) {
  const events = session.snapshotEvents();
  const cached = cache.get(session);
  let state = cached?.state ?? { lastAuto: null, locks: [], whole: false };
  let index = 0;

  if (cached !== undefined &&
      events.length >= cached.length &&
      events[cached.length - 1]?.seq === cached.lastSeq) {
    index = cached.length;
  } else {
    state = { lastAuto: null, locks: [], whole: false };
  }

  for (; index < events.length; index += 1) {
    const event = events[index];
    if (event.type === 'session/title') state = foldTitleEvent(state, event.data);
  }

  cache.set(session, {
    length: events.length,
    lastSeq: events[events.length - 1]?.seq,
    state,
  });
  return state;
}
```

- 只在标题事件上更新；其他事件原样返回。
- 缓存用 `WeakMap<Session, ...>`，session 销毁自动回收。
- 如果日志被压缩/替换导致长度或 seq 对不上，整段重折；标题事件很少，成本可接受。
- 这是“从日志推导”的轻量实现，不依赖宿主 zod/schema；如果以后插件作为 bundle 安装并允许依赖，
  可以换成 `ctx.sessionProjections` 的 host-only unit，获得 checkpoint 和 O(1) 读取。

### 6.6 冲突与降级

```js
let providerRegistered = false;
try {
  ctx.sessionTitle.register(provider);   // 返回的 disposer 已挂在插件 fiber 上
  providerRegistered = true;
} catch (error) {
  ctx.logger.warn(
    'agent-session-titles: 另一个标题 provider 已注册，插件降级为不启用。' +
    '请在插件页关闭 session-title-llm / optional-session-title-all-prompts，' +
    '或使用安装器写入的用户 patch 块。'
  );
}
if (!providerRegistered) return;
```

安装器的用户 patch 块已经把已知 provider 都禁用；运行时兜底是为了应对未来新增的第三方标题插件，
保证不会把整个 profile 弄挂。

### 6.7 子代理

- `session.header.origin === 'subagent'` 时，工具直接返回 no-op；
- provider 的 `first-prompt` 本来就不会给子会话调度；
- 系统提示段仍然全局可见，文案里写明“仅根会话维护标题”，避免子代理浪费调用。

---

## 7. 安装器

### 7.1 新增参数

```text
--dsh                 安装 DeepSeek Harness 插件
--dsh-profile <name>  指定 profile，可重复；默认 desktop + web（存在时）
--all                 Codex + Claude Code + DeepSeek Harness
--remove-dsh          删除受管块和插件副本
```

典型命令：

```bash
npx --yes github:panda-z519/agent-session-titles --dsh --lang zh
```

`--both` 保持现有语义（Codex + Claude Code），不把 DSH 塞进去，避免老用户升级时被意外修改。
`--lang` 同时写入 DSH 受管块的 `config.language`；未指定时读取现有受管块的语言，没有则用 `zh`。
不指定 `--dsh` / `--all` 时，自动模式不改 DSH profile；只装 Codex/Claude 的用户不会被顺手改配置。
`--rules` / `--remove-rules` 对 DSH 不写全局 `AGENTS.md`：标题规则由插件的系统提示段注入，避免
和 `~/.dsh/AGENTS.md` / `~/.agents/AGENTS.md` 重复。安装器仍会扫描这两个文件里疑似手写的标题
规则，只提示行号，不修改内容。

### 7.2 安装步骤

1. 检查 `dsh` 命令或 `~/.dsh` 是否存在；
2. 解析目标 profile（`$DSH_HOME/profiles/<name>/cordis.patch.yml`）；
3. 复制 `plugins/dsh-session-titles/` 到 `~/.dsh/plugins/dsh-session-titles/`（整体替换旧副本）；
4. 计算从 profile 目录到 `lib/index.js` 的相对路径，统一用 `/`；
5. 在 `cordis.patch.yml` 写入/替换受管块；
6. 备份原文件；写入失败或校验失败时恢复；
7. 非 desktop profile 用 `dsh --profile <name> --dump-config` 校验：
   - `agent-session-titles` 行存在，`name` 解析为 `file://.../lib/index.js`；
   - `session-title-llm` 带 `disabled: true`；
   - `optional-session-title-all-prompts`（如果存在）带 `disabled: true`；
8. 提示重启 DSH。

相对路径用 `path.relative(profileDir, entry)` 计算后把 `\` 换成 `/`，loader 会按 URL 解析，Windows
也能用。当前根 `package.json` 的 `os` 仍限制 `darwin`/`linux`；如果要在 Windows 上安装 DSH，
需要同步放开这个限制并补 Windows 测试。

### 7.3 YAML 编辑策略

不需要引入 YAML 依赖，按受管块做文本替换即可：

- 文件里有 `# >>> agent-session-titles (managed) >>>` 到
  `# <<< agent-session-titles (managed) <<<`：整块替换；
- 没有受管块，且文件只有注释和一行 `[]`：把 `[]` 替换成受管块；
- 没有受管块，文件是顶层序列：在末尾追加受管块；
- 文件看起来是顶层 mapping（不是序列）：中止并提示手动处理；
- 写前备份为 `cordis.patch.yml.bak-<timestamp>`；
- 写入用临时文件 + rename，避免半截文件。

默认 profile 的 `cordis.patch.yml` 是“注释 + `[]`”，所以第 2 种情况最常见。受管块由安装器
维护，重装会整块替换；需要额外 config（例如 `maxTitleBytes`）时，在受管块之后另写一条
`- id: agent-session-titles config: {...}` 覆盖，或把它做成安装器参数。

### 7.4 桌面端

桌面端不需要 `dsh plugin`，也不需要改 `package.json`。安装器只改用户 patch 文件 + 复制插件。
重启 Electron 应用后，loader 会按 patch 里的相对路径 import 插件。

如果应用正在运行，安装器提示先退出或重启；不要在应用写 patch 的同时并发写入。

`desktop` profile 的 CLI 限制只针对 `--dump-config`（“profile is managed exclusively by the
Electron application”）；`dsh plugin --profile desktop <pnpm args>` 是通行的，所以 bundle 安装能在
桌面端 profile 上做。要只读地检查 desktop 的组合结果，把 profile 目录复制到临时 `DSH_HOME`
下换个名字再 dump：

```bash
# 先把 ~/.dsh/profiles/desktop 复制成 /tmp/dsh-verify/profiles/desktop-verify，
# 并把 ~/.dsh/plugins 复制到 /tmp/dsh-verify/plugins（保持相对软链可解析）
DSH_HOME=/tmp/dsh-verify sh "$DSH" --profile desktop-verify --dump-config
```

### 7.5 可选：bundle 安装路径（插件页可见）

同一份 `plugins/dsh-session-titles/` 可以带：

```json
{
  "name": "dsh-session-titles",
  "type": "module",
  "exports": { ".": "./lib/index.js", "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "dshTarget": "0.2.1-rc.3",
  "files": ["lib", "cordis.patch.yml", "locale", "icon.svg", "README.md"]
}
```

bundle 的 `cordis.patch.yml`：

```yaml
- id: session-title-llm
  disabled: true

- id: optional-session-title-all-prompts
  disabled: true

- insert:
    - id: agent-session-titles
      name: dsh-session-titles
      config:
        language: zh
```

安装步骤（每个 profile 各做一次）：

1. 删掉安装器写入的受管块，否则 `agent-session-titles` 行会被插入两次；
2. `dsh plugin --profile <profile> add "link:$HOME/.dsh/plugins/dsh-session-titles"`，或在插件页用
   **添加插件 → 安装第三方插件** 填本地目录绝对路径（页面会顺带写依赖、bundle 选择和 pnpm）；
3. 确认 `package.json` 的 `dsh.profile.bundles` **末尾**是 `dsh-session-titles`：bundle patch 按该
   顺序应用，放最后才能让禁用覆盖实验性 all-prompts bundle 重新插入的 provider；
4. 重启 DSH。

`web` profile 不含实验性 titles bundle，重启时 loader 会打印
`patch: entry "optional-session-title-all-prompts" not found` 并跳过，属于无害警告。

**不要同时使用安装器受管块和 bundle 安装**；bundle 安装后卸载走插件页 + `dsh plugin … remove`，
不要再跑 `--remove-dsh`（它会把共享插件副本删掉，bundle 的 `link:` 依赖随即失效）。

### 7.6 卸载

`--remove-dsh`：

1. 从目标 profile 的 `cordis.patch.yml` 删除受管块；
2. 如果删除后文件只剩注释，写回 `[]`；
3. 删除 `~/.dsh/plugins/dsh-session-titles/`；
4. 不删除已有会话标题事件；
5. 提示重启。

多 profile 共用同一份插件副本；只有所有目标 profile 的受管块都删除后，才删除共享副本，否则保留
给仍在使用的 profile。

如果用户之前通过 Plugin Manager 装过 bundle，另行在插件页移除。

bundle 安装的用户不要跑 `--remove-dsh`：它删的是 `~/.dsh/plugins/dsh-session-titles/` 这份共享
副本，bundle 的 `link:` 依赖会指向空目录。要卸载就先 `dsh plugin --profile <p> remove
dsh-session-titles`，再从 `dsh.profile.bundles` 移除包名。

---

## 8. 验证清单

### 8.1 单元测试（不依赖 DSH）

- `parseTitle`：中文/英文分隔符、混合分隔符、空段、四段、前后空白；
- `foldTitleState`：provider → user 改一段 → provider → user 改另一段；fallback → user 三段式；
  user 自由格式 → user 三段式恢复；
- `mergeTitle`：状态锁、中间段锁、进展锁、状态词非法、分隔符出现在段内；
- `topicFromMessage`：去口头语、取第一个分句、去尾助词，不把整句截成“的”结尾的碎片；
- `summarizeConversation`：多用户消息、跳过纯路径、优先非路径主题；
- `mergeTitle` 中间段：`summary` 可修正未锁定摘要，手动锁定后保留；
- `fitTitle`：80 字节边界、中文/英文、emoji/多字节、裁剪顺序；
- `formatTitle` / `normalizeSegment`。
- `dsh-plugin.test.cjs`：用 mock ctx 验证 provider/tool/section 注册、工具经 `refresh()` 提交、
  手动改名后下一次消息刷新、自由格式拒绝覆盖、子代理 no-op。

### 8.2 安装器测试（临时目录）

- 新 profile：注释 + `[]` → 受管块；
- 已有序列：末尾追加；
- 重复安装：整块替换，不重复；
- 删除：恢复 `[]`，保留其他条目；
- 顶层 mapping：中止并提示；
- 备份文件存在；
- 相对路径计算（含空格/Windows 分隔符）。

### 8.3 手工验证（真实 DSH）

1. 安装后重启 DSH，新建会话，发一条需求；
2. 侧边栏应在首轮出现 `聊天｜<需求>｜刚开始`，Agent 理解后变成 `摸底/方案｜...`；
3. 中途让 Agent 开始改代码、跑测试、修错，标题应即时变化，不需要等回合结束；
4. 双击侧边栏改名，只改“当前进展”，再让 Agent 进入下一阶段：进展保持手改值，其他段更新；
5. 把整条标题改成自由格式，再让 Agent 更新：标题整体保留，工具返回“自由格式”提示；
6. 再改回三段式：恢复自动更新；
7. 重启 DSH：标题和段锁保持；
8. fork 一个会话：标题和段锁随事件复制；
9. 检查会话日志里 `session/title` 的 `source.provider === 'agent-session-titles'`；
10. `dsh --profile web --dump-config` 检查受管块和 provider 禁用；
11. 需要确认插件是否真的注册成功时，设置
    `AGENT_SESSION_TITLES_DIAGNOSTIC=/tmp/dsh-title-diag.json` 启动 profile，检查输出里的
    `provider`、`tool`、`section` 是否为 `true`。

---

## 9. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| provider 唯一性冲突 | 插件注册失败，标题仍由别的 provider 管 | 用户 patch 层禁用已知 provider；运行时 catch 并给清晰日志 |
| Agent 不调用工具 | 只有三段式兜底，进展不更新 | 系统提示段 + 工具描述强调时机；后续可选“回合结束 LLM 兜底” |
| 工具/提示段占用上下文 | 每轮少量 token | 文案精简；标题事件 log-only，不进入模型上下文 |
| 80 字节上限 | 长标题被截断 | `fitTitle` 按段裁剪；需要更长时同时调大服务与插件配置 |
| 桌面 profile 由 Electron 独占 | `--dump-config` 被拒绝 | 安装器只改用户 patch 文件 + 相对路径加载；bundle 安装用 `dsh plugin` 的 pnpm 转发（可用）；校验靠临时 `DSH_HOME` 副本 |
| bundle 顺序变化 | bundle 内的禁用失效 | 安装器把禁用放在最后应用的用户 patch 层 |
| 应用正在运行时写 patch | 并发写冲突 | 提示退出/重启；临时文件 + rename；备份 |
| 应用/插件管理器重写 `cordis.patch.yml` | 受管块被移动或覆盖 | 注释标记 + 重装可恢复；卸载用 `--remove-dsh` |
| 用户改名 pin 后不再自动 | 标题停在手改值 | 下一次用户消息/工具调用时 `refresh()` 解除 pin |
| 自由格式标题 | 自动更新停止 | `whole` 模式整体保留；用户改回三段式后恢复 |
| 子代理调用工具 | 无意义事件 | 工具对 `origin === 'subagent'` 直接 no-op |
| DSH 版本漂移 | 服务/事件签名变化 | 只依赖公开 `ctx` 服务与 `session/title`；固定测试版本；发布时标注 `dshTarget` |
| 插件无 locale/icon（可选 bundle） | 插件页显示默认图标 | 提供 `locale/{zh,en}.json` + `icon.svg` |
| 卸载后内置 provider 仍被禁用 | 标题退回 fallback | `--remove-dsh` 删除整个受管块；不要只关插件行 |
| 受管块与 bundle 并用 | `agent-session-titles` 行插两次 | 两条路径二选一；bundle 安装前先删受管块 |
| bundle 顺序被工具改写 | 禁用失效、内置 provider 抢回标题 | 保持 `dsh-session-titles` 在 `dsh.profile.bundles` 末尾；失效时在插件页关掉 `optional-session-title-all-prompts` |
| 日志压缩/替换 | 折叠缓存失效 | 校验 length/lastSeq，不匹配则整段重折 |

---

## 10. 落地清单

### 10.1 新增文件

```text
plugins/dsh-session-titles/
├── package.json
├── lib/
│   ├── index.js
│   ├── title.js
│   └── messages.js
├── locale/
│   ├── zh.json
│   └── en.json
├── icon.svg
└── README.md
tests/
├── dsh-title.test.cjs
├── dsh-plugin.test.cjs
└── installer-dsh.test.cjs
```

### 10.2 修改文件

- `bin/agent-session-titles.cjs`：新增 `--dsh` / `--dsh-profile` / `--all` / `--remove-dsh`；
  实现受管块读写、profile 探测、备份与校验；
- `package.json`：确认 `files` 的 `plugins/` 覆盖 DSH 插件（已覆盖，无需新增）；版本升到
  `0.7.0`；keywords 加 `deepseek-harness`、`dsh`、`dsh-plugin`。新测试放在
  `tests/*.test.cjs`，现有 `test` 脚本会自动执行，无需改脚本；
- `README.md` / `README.en.md`：新增“DeepSeek Harness（实验性）”一节，说明桌面端安装方式、
  80 字节限制、卸载；
- `AGENT_INSTALL.md`：给 Agent 的 DSH 安装步骤（复制插件 + 写受管块 + 重启）；
- `使用说明.md`：手工安装/排查；
- `.github/workflows/test.yml`：无需改，`npm test` 会覆盖新测试。

### 10.3 实施顺序

1. `lib/title.js` + 单元测试（纯函数，先把语义钉死）；
2. `lib/index.js` 的 provider/tool/instructions 接线；
3. 安装器受管块读写 + 测试；
4. 真实桌面端手工验证；
5. 文档与版本号；
6. 再考虑可选 bundle 发布与 Plugin Manager 路径。

---

## 11. 附录：实测证据

### 11.1 相对路径插件行会被 loader 解析为 file URL

在临时 `$DSH_HOME` 里建一个最小 profile：

```yaml
# /tmp/dsh-probe-home/profiles/probe/cordis.patch.yml
- id: session-title-llm
  disabled: true
- insert:
    - id: probe-plugin
      name: ../../plugins/probe-plugin/index.js
```

`dsh --profile probe --dump-config` 的输出：

```text
# == @deepseek-ai/dsh-base, patched by /tmp/dsh-probe-home/profiles/probe/cordis.patch.yml
- id: session-title-llm
  name: '@deepseek-ai/dsh-session-title-first-prompt-llm'
  ...
  disabled: true

- id: probe-plugin
  name: file:///tmp/dsh-probe-home/plugins/probe-plugin/index.js
```

这证明：

- 用户 patch 层的 `- id: session-title-llm disabled: true` 确实能覆盖内置 provider；
- 相对路径的插件行会被解析成 `file://` URL，直接 import，不需要 pnpm/package.json。

进一步用同一个临时 profile 实际 boot，并让探针插件在 `apply` 里写文件：

```js
export const inject = ['sessionTitle', 'tools', 'systemPrompt'];
export function apply(ctx, config) {
  writeFileSync('/tmp/probe-apply.txt', JSON.stringify({
    config,
    hasSessionTitle: typeof ctx.sessionTitle,
    hasTools: typeof ctx.tools,
    hasSystemPrompt: typeof ctx.systemPrompt,
  }));
}
```

输出：

```json
{"config":{"language":"zh","maxTitleBytes":80},"hasSessionTitle":"object","hasTools":"object","hasSystemPrompt":"object"}
```

这证明：

- 相对路径插件不仅被 compose，而且被实际 import、mount；
- patch 行里的 `config` 原样传到 `apply(ctx, config)`；
- `inject` 声明的 `sessionTitle`、`tools`、`systemPrompt` 都可用。

因此“复制插件 + 用户 patch 相对路径插入”可以完全绕开 pnpm、`dsh.profile.bundles` 和
`dsh plugin --profile desktop` 的 CLI 限制。

### 11.2 本会话的 fallback 标题

```text
$ zstd -dc ~/.dsh/sessions/--Users-zsq-Documents-other-agent-session-titles--/session-*/session.v4.jsonl.zstd \
  | grep session/title
seq 18  "这个项目需要兼容当前软件 dee"  source=fallback
```

这就是 `fallbackMaxBytes: 40` 的效果，也是本方案要解决的第一个体验问题。

### 11.3 关键包路径（安装版）

```text
<dsh>/node_modules/@deepseek-ai/dsh-session-title/
<dsh>/node_modules/@deepseek-ai/dsh-session-title-first-prompt-llm/
<dsh>/node_modules/@deepseek-ai/dsh-session-title-all-prompts-llm/
<dsh>/node_modules/@deepseek-ai/dsh-experimental-session-titles-bundle/cordis.patch.yml
<dsh>/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml
<dsh>/node_modules/@deepseek-ai/dsh-tools/
<dsh>/node_modules/@deepseek-ai/dsh-system-prompt/
<dsh>/node_modules/@deepseek-ai/dsh-session-projection/
```

桌面端这些包在 `DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/` 下；
CLI 安装版在 `~/.local/lib/node_modules/@deepseek-ai/dsh/node_modules/` 下。

### 11.4 bundle 安装路径实测（DSH 0.2.1-rc.5，桌面端）

背景：受管块安装的插件**不出现在插件页**。原因是插件页按 profile 的依赖记录枚举组合包——
`dsh-plugin-manager` 的说明原话是“插件管理依据 profile 的依赖记录”，
`dsh-client-ui-plugin-manager` 的「已安装插件」列的是其他 profile 组合包；patch 层里的外来行
不属于任何组合包，自然无从登记。

迁移步骤（`desktop` 与 `web` 各一次），实测可行：

```bash
# 1. 删掉 cordis.patch.yml 里的受管块（session-title-llm / optional-session-title-all-prompts / insert）
# 2. 加 link 依赖，走宿主自带 pnpm（11.28.5）
sh "$DSH" plugin --profile desktop add "link:$HOME/.dsh/plugins/dsh-session-titles"
# 3. 确认 package.json
#    dependencies:            "dsh-session-titles": "link:/Users/…/.dsh/plugins/dsh-session-titles"
#    dsh.profile.bundles 末尾: "dsh-session-titles"
```

观察结果：

- `dsh plugin --profile desktop …` **没有被拒绝**，pnpm 正常写入依赖与 lockfile，并在
  `node_modules/` 建 `dsh-session-titles -> ../../../plugins/dsh-session-titles` 软链
  （`--dump-config` 才是被 Electron 独占拒绝的那条命令）；
- 依赖写好后，运行中的应用会把这个包**自动追加到 `dsh.profile.bundles` 末尾**；没自动追加时手动
  追加，位置必须最后；
- 把 desktop profile 复制到临时 `DSH_HOME` 改名后 `--dump-config`，组合结果为：

```text
# == @deepseek-ai/dsh-base, patched by @deepseek-ai/dsh-experimental-session-titles-bundle
- id: session-title-llm
  name: '@deepseek-ai/dsh-session-title-first-prompt-llm'
  disabled: true
...
# == @deepseek-ai/dsh-experimental-session-titles-bundle, patched by dsh-session-titles
- id: optional-session-title-all-prompts
  name: '@deepseek-ai/dsh-session-title-all-prompts-llm'
  disabled: true
...
# == dsh-session-titles
- id: agent-session-titles
  name: dsh-session-titles
  config:
    language: zh
```

即：两个内置 provider 都被禁用，`agent-session-titles` 恰好一行，`web` profile 同样成立（只是
多一条 "entry not found" 无害警告）。重启桌面端后，插件页「已安装插件」出现「会话标题」卡片，
可从页面开关行、改配置、卸载。

结论：**bundle 路径和受管块路径都可用，按需二选一**。受管块路径省事、不碰 `package.json`；
bundle 路径唯一的好处是插件页可管理，代价是删受管块 + 依赖 + bundles 顺序 + 重启。
