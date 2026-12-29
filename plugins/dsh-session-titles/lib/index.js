/**
 * DeepSeek Harness Host 插件：三段式会话标题。
 *
 * 设计要点：
 * - 注册唯一的 sessionTitle provider，不调用 LLM；
 * - Agent 通过 set_session_title 提交阶段变化，工具合并段锁后调用 refresh()；
 * - 段锁从 session/title 事件历史推导，不写旁路状态文件；
 * - 不 import 任何 @deepseek-ai/* 包，支持用户 patch 的相对路径直接加载。
 */

import { writeFileSync } from "node:fs";
import {
  DEFAULT_STATUS_MODE,
  SEPARATORS,
  STATUSES,
  fallbackTitle,
  fitTitle,
  foldTitleStateEvent,
  looksLikeBadTopic,
  mergeTitle,
  normalizeCustomStatuses,
  normalizeText,
  parseTitle,
  shouldLockSummaryBeforeMerge,
  summarizeConversation,
} from "./title.js";
import { MESSAGES, errorMessage } from "./messages.js";

export const name = "agent-session-titles";
export const inject = ["sessionTitle", "tools", "systemPrompt", "sessionProjections"];

const PROVIDER_ID = "agent-session-titles";
const TOOL_NAME = "set_session_title";
const SECTION_NAME = "agent-session-titles";

/** 校验插件 config；无效字段回退到安全默认值。 */
export function resolveSettings(config) {
  const language = config?.language === "en" ? "en" : "zh";
  const requested = Number(config?.maxTitleBytes);
  const maxBytes = Number.isInteger(requested) && requested >= 20 ? requested : 80;
  const statusMode = config?.statusMode === "strict" ? "strict" : DEFAULT_STATUS_MODE;
  const customStatuses = normalizeCustomStatuses(config?.customStatuses);
  return {
    language,
    maxBytes,
    statusMode,
    customStatuses,
    text: MESSAGES[language],
    statuses: STATUSES[language],
    separator: SEPARATORS[language],
  };
}

function createRuntime(settings) {
  return {
    settings,
    providerRegistered: false,
    toolRegistered: false,
    sectionRegistered: false,
    pendingTitles: new WeakMap(),
    foldCache: new WeakMap(),
    mutex: new WeakMap(),
    timers: new Map(),
    dispose() {
      for (const entry of this.timers.values()) {
        clearTimeout(entry.timer);
      }
      this.timers.clear();
    },
  };
}

/** 仅在显式设置环境变量时写一份注册诊断，便于本地验证。 */
function writeDiagnostic(runtime) {
  const target = process.env.AGENT_SESSION_TITLES_DIAGNOSTIC;
  if (!target) {
    return;
  }
  try {
    writeFileSync(
      target,
      `${JSON.stringify(
        {
          provider: runtime.providerRegistered,
          tool: runtime.toolRegistered,
          section: runtime.sectionRegistered,
          language: runtime.settings.language,
          maxBytes: runtime.settings.maxBytes,
        },
        null,
        2,
      )}\n`,
    );
  } catch {
    // 诊断失败不影响插件本身。
  }
}

function emptyState() {
  return { lastAuto: null, locks: [], whole: false, summaryAutoLocked: false, userTurns: 0 };
}

/** 从 Session 日志增量折叠标题状态（同步统计人类用户消息轮次以确定性推导 5 轮定型锁）。 */
export function foldTitleState(runtime, session) {
  const events = session.snapshotEvents();
  const cached = runtime.foldCache.get(session);
  let state = emptyState();
  let index = 0;
  if (
    cached !== undefined &&
    events.length >= cached.length &&
    events[cached.length - 1]?.seq === cached.lastSeq
  ) {
    state = cached.state;
    index = cached.length;
  }
  let userTurns = state.userTurns ?? 0;
  for (; index < events.length; index += 1) {
    const event = events[index];
    if (event.type === "user/message" && event.data?.source?.kind === "user") {
      userTurns += 1;
    } else if (event.type === "session/title") {
      state = foldTitleStateEvent(state, event.data, {
        turnCount: userTurns,
        ourProviderId: PROVIDER_ID,
      });
    }
  }
  state = { ...state, userTurns };
  runtime.foldCache.set(session, {
    length: events.length,
    lastSeq: events[events.length - 1]?.seq,
    state,
  });
  return state;
}

/** 找第一条合格的人类用户消息，作为初始需求兜底。 */
export function firstUserMessage(ctx, session) {
  const input = ctx.sessionProjections?.stateOf?.(session, "titleInput");
  if (input?.first?.text && normalizeText(input.first.text)) {
    return input.first.text;
  }
  for (const event of session.snapshotEvents()) {
    if (event.type !== "user/message" || event.data?.source?.kind !== "user") {
      continue;
    }
    const text = (event.data.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    if (normalizeText(text)) {
      return text;
    }
  }
  return "";
}

/** 收集整个会话的人类用户消息，供中间段摘要使用。 */
export function allUserMessages(session) {
  const messages = [];
  for (const event of session.snapshotEvents()) {
    if (event.type !== "user/message" || event.data?.source?.kind !== "user") {
      continue;
    }
    const text = (event.data.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    if (normalizeText(text)) {
      messages.push(text);
    }
  }
  return messages;
}

function messageSeqs(request) {
  const seqs = (request.messages ?? []).map((message) => message.seq);
  if (seqs.length === 0) {
    throw new Error("agent-session-titles: no eligible user messages");
  }
  return seqs;
}

function registerProvider(ctx, runtime) {
  if (ctx.sessionTitle === undefined) {
    ctx.logger?.warn?.("agent-session-titles: sessionTitle service is unavailable");
    return false;
  }
  try {
    ctx.sessionTitle.register({
      id: PROVIDER_ID,
      automatic: "first-prompt",
      async generate(request) {
        request.signal?.throwIfAborted?.();
        const pending = runtime.pendingTitles.get(request.session);
        if (pending !== undefined) {
          runtime.pendingTitles.delete(request.session);
          return { title: pending, messageSeqs: messageSeqs(request) };
        }
        const current = request.currentTitle;
        if (current !== undefined) {
          if (current.source?.kind === "user") {
            return { title: current.title, messageSeqs: messageSeqs(request) };
          }
          if (current.source?.kind === "provider" && current.source.provider === PROVIDER_ID) {
            const parsed = parseTitle(current.title);
            if (parsed !== null) {
              const state = foldTitleState(runtime, request.session);
              const turnCount = Math.max(state.userTurns ?? 0, (request.messages ?? []).length);
              const summaryLocked = shouldLockSummaryBeforeMerge({
                currentTitle: current.title,
                summaryAutoLocked: state.summaryAutoLocked,
                turnCount,
              });
              if (
                !state.locks.includes("initial_request") &&
                !summaryLocked &&
                looksLikeBadTopic(parsed.parts[1], parsed.language)
              ) {
                const texts = (request.messages ?? []).map((message) => message.text);
                const better = summarizeConversation(
                  texts,
                  parsed.language,
                  runtime.settings.maxBytes,
                );
                if (better && better !== parsed.parts[1]) {
                  const title = fitTitle(
                    [parsed.parts[0], better, parsed.parts[2]],
                    parsed.language,
                    runtime.settings.maxBytes,
                  );
                  if (title) {
                    return { title, messageSeqs: messageSeqs(request) };
                  }
                }
              }
            }
            return { title: current.title, messageSeqs: messageSeqs(request) };
          }
          if (parseTitle(current.title) !== null) {
            return { title: current.title, messageSeqs: messageSeqs(request) };
          }
        }
        const texts = (request.messages ?? []).map((message) => message.text);
        return {
          title: fallbackTitle(texts, runtime.settings.language, runtime.settings.maxBytes),
          messageSeqs: messageSeqs(request),
        };
      },
    });
    runtime.providerRegistered = true;
    return true;
  } catch (error) {
    runtime.providerRegistered = false;
    ctx.logger?.warn?.(
      `agent-session-titles: another title provider is already registered; plugin disabled. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

async function withMutex(runtime, session, work) {
  const previous = runtime.mutex.get(session) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => gate);
  runtime.mutex.set(session, queued);
  await previous.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (runtime.mutex.get(session) === queued) {
      runtime.mutex.delete(session);
    }
  }
}

function registerTool(ctx, runtime) {
  if (ctx.tools === undefined) {
    ctx.logger?.warn?.("agent-session-titles: tools service is unavailable");
    return;
  }
  const settings = runtime.settings;
  ctx.tools.register({
    name: TOOL_NAME,
    description: settings.text.toolDescription,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["status", "progress"],
      properties: {
        status: { type: "string", description: settings.text.statusDescription },
        progress: { type: "string", description: settings.text.progressDescription },
        summary: { type: "string", description: settings.text.summaryDescription },
        initial_request: {
          type: "string",
          description: settings.text.legacyInitialDescription,
        },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["title", "changed", "locked"],
        properties: {
          title: { type: "string" },
          changed: { type: "boolean" },
          locked: { type: "array", items: { type: "string" } },
          language: { type: "string" },
          note: { type: "string" },
        },
      },
      render: (_args, value) => [{ type: "text", text: settings.text.rendered(value) }],
    },
    async execute(args, exec) {
      const session = exec?.agent?.session;
      if (session === undefined) {
        throw new Error("set_session_title: no live session");
      }
      if (session.header?.origin === "subagent") {
        const current = ctx.sessionTitle.get(session);
        return {
          title: current?.title ?? "",
          changed: false,
          locked: [],
          language: settings.language,
          note: settings.text.subagent,
        };
      }
      return withMutex(runtime, session, async () => {
        const state = foldTitleState(runtime, session);
        if (state.whole) {
          throw new Error(settings.text.whole);
        }
        const current = ctx.sessionTitle.get(session);
        const messages = allUserMessages(session);
        const turnCount = Math.max(state.userTurns ?? 0, messages.length);
        const summaryAutoLocked = shouldLockSummaryBeforeMerge({
          currentTitle: current?.title ?? "",
          summaryAutoLocked: state.summaryAutoLocked,
          turnCount,
        });
        const effectiveState =
          summaryAutoLocked && !state.locks.includes("initial_request")
            ? { ...state, locks: [...state.locks, "initial_request"] }
            : state;
        const merged = mergeTitle({
          current,
          state: effectiveState,
          args,
          language: settings.language,
          maxBytes: settings.maxBytes,
          messages,
          statusMode: settings.statusMode,
          customStatuses: settings.customStatuses,
        });
        if (merged.error !== undefined) {
          throw new Error(errorMessage(settings, merged.error));
        }
        const locked = merged.locked.map((segment) =>
          segment === "initial_request" ? "summary" : segment,
        );
        if (current !== undefined && merged.title === current.title) {
          return {
            title: current.title,
            changed: false,
            locked,
            language: merged.language,
          };
        }
        runtime.pendingTitles.set(session, merged.title);
        try {
          const accepted = await ctx.sessionTitle.refresh(session, exec.signal);
          const result = {
            title: accepted?.title ?? merged.title,
            changed: accepted !== undefined,
            locked,
            language: merged.language,
          };
          if (merged.truncated) {
            result.note = settings.text.truncatedNote;
          }
          return result;
        } finally {
          if (runtime.pendingTitles.get(session) === merged.title) {
            runtime.pendingTitles.delete(session);
          }
        }
      });
    },
  });
  runtime.toolRegistered = true;
}

function registerInstructions(ctx, runtime) {
  if (ctx.systemPrompt === undefined) {
    ctx.logger?.warn?.("agent-session-titles: systemPrompt service is unavailable");
    return;
  }
  let order = 2301;
  try {
    order = ctx.systemPrompt.getSectionOrder("TOOL_SESSION_QUERY") + 1;
  } catch {
    // 旧版本没有命名顺序时使用固定值。
  }
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text: runtime.settings.text.section,
  });
  runtime.sectionRegistered = true;
}

function scheduleRefresh(ctx, runtime, session) {
  const existing = runtime.timers.get(session.id);
  if (existing !== undefined) {
    clearTimeout(existing.timer);
  }
  const timer = setTimeout(async () => {
    runtime.timers.delete(session.id);
    try {
      await ctx.sessionTitle.refresh(session);
    } catch (error) {
      ctx.logger?.warn?.(
        `agent-session-titles: refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }, 0);
  runtime.timers.set(session.id, { timer, session });
}

function registerWatcher(ctx, runtime) {
  ctx.on("session/event", (session, event) => {
    if (!runtime.providerRegistered) {
      return;
    }
    if (event.type !== "user/message" || event.data?.source?.kind !== "user") {
      return;
    }
    if (session.header?.origin === "subagent") {
      return;
    }
    const current = ctx.sessionTitle.get(session);
    if (current === undefined) {
      return;
    }
    const state = foldTitleState(runtime, session);
    if (state.whole) {
      return;
    }
    let badTopic = false;
    if (current.source?.kind === "provider" && current.source.provider === PROVIDER_ID) {
      const parsed = parseTitle(current.title);
      const summaryLocked = shouldLockSummaryBeforeMerge({
        currentTitle: current.title,
        summaryAutoLocked: state.summaryAutoLocked,
        turnCount: state.userTurns ?? 0,
      });
      badTopic =
        parsed !== null &&
        !state.locks.includes("initial_request") &&
        !summaryLocked &&
        looksLikeBadTopic(parsed.parts[1], parsed.language);
    }
    const needsRefresh =
      current.source?.kind === "user" ||
      current.source?.kind === "fallback" ||
      (current.source?.kind === "provider" && current.source.provider !== PROVIDER_ID) ||
      badTopic;
    if (needsRefresh) {
      scheduleRefresh(ctx, runtime, session);
    }
  });

  ctx.on("session/disposed", (session) => {
    const entry = runtime.timers.get(session.id);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      runtime.timers.delete(session.id);
    }
  });
}

export function apply(ctx, config) {
  const runtime = createRuntime(resolveSettings(config));
  if (!registerProvider(ctx, runtime)) {
    writeDiagnostic(runtime);
    return;
  }
  registerTool(ctx, runtime);
  registerInstructions(ctx, runtime);
  registerWatcher(ctx, runtime);
  writeDiagnostic(runtime);
  ctx.effect?.(() => () => runtime.dispose());
}
