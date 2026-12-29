/**
 * 三段式会话标题纯函数：解析、格式化、会话摘要提取、段锁合并与 UTF-8 字节预算。
 *
 * 与全仓各 JS 插件（Antigravity / Gemini CLI / T3 Code / DSH）保持一致的核心规则，零第三方依赖。
 */

export const SEGMENTS = ["status", "initial_request", "progress"];

export const SUMMARY_LOCK_MAX_TURNS = 5;

export const IMPLEMENTATION_STATUSES = {
  zh: ["开发中", "测试", "修复", "已完成"],
  en: ["Building", "Testing", "Fixing", "Completed"],
};

export const STATUS_MODES = ["flexible", "strict"];
export const DEFAULT_STATUS_MODE = "flexible";

// 前期探索/等待态：这些状态本身不触发“进入实施阶段提前锁定中间段”，其余合法执行/审查/发布/验收态均触发提前定型。
export const PRE_IMPLEMENTATION_STATUSES = {
  zh: ["聊天", "摸底", "调研", "排查", "方案", "待确认", "搁置"],
  en: [
    "Chatting",
    "Scoping",
    "Researching",
    "Investigating",
    "Planning",
    "Awaiting confirmation",
    "Paused",
  ],
};

const ZH_PRE_IMPL_PATTERN =
  /(?:聊天|闲聊|问答|咨询|摸底|调研|排查|方案|规划|讨论|待确认|待拍板|待审批|待评审|确认中|搁置|暂缓)/u;
const ZH_STRONG_IMPL_PATTERN = /(?:开发中|修复中|实施中|审查中|发布中|发版中|部署中|验收中|上线中|已完成)/u;
const EN_PRE_IMPL_PATTERN =
  /\b(?:chat(?:ting)?|scop(?:e|ing)|research(?:ing)?|investigat(?:e|ing|ion)|plan(?:ning)?|paus(?:e|ed|ing)|hold(?:ing)?|(?:await(?:ing)?|wait(?:ing)?|pending|need(?:ing)?)\s+confirm\w*|confirming)\b/iu;

const STATUS_FORBIDDEN_PUNCT =
  /[，。；：！？、,.!?;:()（）\[\]【】{}<>《》"'`~@#$%^&*+=\\\/|｜]/u;
const ZH_FLEX_STATUS_ALLOWED = /^[\u3400-\u9fffA-Za-z0-9-]+$/u;
const EN_FLEX_STATUS_ALLOWED = /^[A-Za-z][A-Za-z0-9 -]*$/u;
const CJK_OR_EAST_ASIAN_PATTERN = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u;
const URL_OR_FILE_EXT_PATTERN = /(?:https?:\/\/|file:\/\/|~\/|\.[a-z0-9]{1,5}\b)/iu;
const STATUS_ERROR_PATTERN =
  /^(?:(?:type|syntax|reference|range)?error|exception|fatal|panic)\s*:|^traceback\s*\(|^uncaught\s+\w*error\b|^invalid\s+[a-z0-9_-]+\s+name\b|^failed\s+to\s+/iu;

export const STATUSES = {
  zh: ["聊天", "摸底", "方案", "开发中", "测试", "修复", "待确认", "已完成", "搁置"],
  en: [
    "Chatting",
    "Scoping",
    "Planning",
    "Building",
    "Testing",
    "Fixing",
    "Awaiting confirmation",
    "Completed",
    "Paused",
  ],
};

// 仅做零歧义词形变体归一化（如「测试中」→「测试」），绝不映射有歧义词。
export const STATUS_ALIASES = {
  zh: {
    聊天中: "聊天",
    摸底中: "摸底",
    方案中: "方案",
    开发: "开发中",
    测试中: "测试",
    修复中: "修复",
    待确认中: "待确认",
    等待确认: "待确认",
    完成: "已完成",
    已完结: "已完成",
    搁置中: "搁置",
  },
  en: {
    chat: "Chatting",
    scope: "Scoping",
    plan: "Planning",
    build: "Building",
    test: "Testing",
    fix: "Fixing",
    "waiting for confirmation": "Awaiting confirmation",
    done: "Completed",
    complete: "Completed",
    finished: "Completed",
    pause: "Paused",
  },
};

// 仅匹配带明确机器报错格式特征的文本，避免误杀「error handling 方案」「invalid token 提示」等正常需求。
const ERROR_LOG_PATTERN =
  /^(?:(?:type|syntax|reference|range)?error|exception|fatal|panic)\s*:|^traceback\s*\(|^uncaught\s+\w*error\b|^invalid\s+[a-z0-9_-]+\s+name\b|^failed\s+to\s+[a-z0-9_.-]+:/iu;

export const SEPARATORS = { zh: "｜", en: " | " };

export const DEFAULT_MAX_BYTES = 96;

const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu;
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu;
const ESC_SEQUENCE = /\u001B[@-_]/gu;
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu;

/** 去掉控制字符、折叠空白，得到一行可展示文本。 */
export function normalizeText(input) {
  if (typeof input !== "string") {
    return "";
  }
  return input
    .replace(OSC_SEQUENCE, "")
    .replace(CSI_SEQUENCE, "")
    .replace(ESC_SEQUENCE, "")
    .replace(CONTROL_CHARACTER, "")
    .replace(DIRECTIONAL_CONTROL, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** 把标题里的分隔符替换为空格，避免摘要把标题拆成四段。 */
export function stripSeparators(input) {
  return normalizeText(input)
    .replaceAll(SEPARATORS.zh, " ")
    .replaceAll("|", " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** 判断一个段里是否含有标题分隔符。 */
export function hasSeparator(input) {
  const text = normalizeText(input);
  return text.includes(SEPARATORS.zh) || text.includes("|");
}

/** 按 UTF-8 字节上限截断，不切断 Unicode 码点。 */
export function truncateUtf8(input, maxBytes) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return input;
  }
  let used = 0;
  let output = "";
  for (const character of input) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > maxBytes) {
      break;
    }
    output += character;
    used += bytes;
  }
  return output;
}

/**
 * 解析三段式标题。中英文分隔符都尝试；同时匹配两种（歧义）时返回 null。
 * @returns {{language: 'zh'|'en', parts: [string,string,string]}|null}
 */
export function parseTitle(value) {
  const text = normalizeText(value);
  if (!text) {
    return null;
  }
  const matches = [];
  for (const language of Object.keys(SEPARATORS)) {
    const parts = text.split(SEPARATORS[language]).map((part) => part.trim());
    if (parts.length === 3 && parts.every(Boolean)) {
      matches.push({ language, parts });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/** 用指定语言的分隔符格式化三段式标题。 */
export function formatTitle(parts, language) {
  const separator = SEPARATORS[language] ?? SEPARATORS.zh;
  const normalized = parts.map(normalizeText);
  if (normalized.length !== 3 || normalized.some((part) => !part)) {
    return "";
  }
  return normalized.join(separator);
}

/** 判断在灵活模式下是否为合法的受控状态短语（防长句、标点、路径、报错、跨语言混写）。 */
export function isValidFlexibleStatus(value, language) {
  const normalized = normalizeText(value);
  if (!normalized || hasSeparator(normalized)) {
    return false;
  }
  if (
    STATUS_FORBIDDEN_PUNCT.test(normalized) ||
    URL_OR_FILE_EXT_PATTERN.test(normalized) ||
    SENSITIVE_PATTERN.test(normalized) ||
    STATUS_ERROR_PATTERN.test(normalized)
  ) {
    return false;
  }
  if (language === "en") {
    if (CJK_OR_EAST_ASIAN_PATTERN.test(normalized) || !EN_FLEX_STATUS_ALLOWED.test(normalized)) {
      return false;
    }
    const words = normalized.split(/\s+/u).filter(Boolean);
    const bytes = Buffer.byteLength(normalized, "utf8");
    return words.length >= 1 && words.length <= 3 && bytes >= 2 && bytes <= 24;
  }
  if (!ZH_FLEX_STATUS_ALLOWED.test(normalized) || /[的了吗呢吧啊呀]$/u.test(normalized)) {
    return false;
  }
  const chars = [...normalized];
  const cjkCount = chars.filter((character) => /[\u3400-\u9fff]/u.test(character)).length;
  const bytes = Buffer.byteLength(normalized, "utf8");
  return cjkCount >= 2 && chars.length >= 2 && chars.length <= 8 && bytes <= 18;
}

/** 标准化自定义状态列表。 */
export function normalizeCustomStatuses(customStatuses) {
  if (!Array.isArray(customStatuses)) {
    return [];
  }
  const seen = new Set();
  const output = [];
  for (const item of customStatuses) {
    const cleaned = normalizeText(item);
    if (!cleaned || hasSeparator(cleaned) || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    output.push(cleaned);
  }
  return output;
}

/**
 * 校验状态词：
 * 1. 优先命中内置推荐词与零歧义变体别名（如「测试中」→「测试」）；
 * 2. 其次命中 customStatuses；
 * 3. strict 模式未命中则拒绝；flexible 模式（默认）放行受控短语（中文 2–6 字无标点，英文 1–3 词）。
 */
export function validateStatus(
  value,
  language,
  { statusMode = DEFAULT_STATUS_MODE, customStatuses = [] } = {},
) {
  const normalized = normalizeText(value);
  if (!normalized || hasSeparator(normalized)) {
    return null;
  }
  const list = STATUSES[language] ?? STATUSES.zh;
  if (list.includes(normalized)) {
    return normalized;
  }
  const aliases = STATUS_ALIASES[language] ?? STATUS_ALIASES.zh;
  const key = language === "en" ? normalized.toLowerCase() : normalized;
  if (aliases[key]) {
    return aliases[key];
  }
  const customs = normalizeCustomStatuses(customStatuses);
  if (customs.length > 0) {
    const matched =
      language === "en"
        ? customs.find((item) => item.toLowerCase() === normalized.toLowerCase())
        : customs.find((item) => item === normalized);
    if (matched) {
      return matched;
    }
  }
  if (statusMode === "strict") {
    return null;
  }
  return isValidFlexibleStatus(normalized, language) ? normalized : null;
}

/** 判断状态是否属于前期探索/等待态（不触发中间段提前锁定）。 */
export function isPreImplementationStatus(status, language = "zh") {
  const canonical = validateStatus(status, language) ?? normalizeText(status);
  if (!canonical) {
    return true;
  }
  const preList = PRE_IMPLEMENTATION_STATUSES[language] ?? PRE_IMPLEMENTATION_STATUSES.zh;
  if (language === "en") {
    if (preList.some((item) => item.toLowerCase() === canonical.toLowerCase())) {
      return true;
    }
    return EN_PRE_IMPL_PATTERN.test(canonical);
  }
  if (preList.includes(canonical)) {
    return true;
  }
  if (ZH_STRONG_IMPL_PATTERN.test(canonical)) {
    return false;
  }
  return ZH_PRE_IMPL_PATTERN.test(canonical);
}

const ZH_CLAUSE_SPLIT = /[，。；：！？、\n\r]/u;
const EN_CLAUSE_SPLIT = /[,.!?;:\n\r]/u;

const ZH_LEADING_FILLERS = [
  /^这个项目(?:需要|要)?/u,
  /^这个(?:项目)?/u,
  /^项目/u,
  /^帮我/u,
  /^请(?:你)?/u,
  /^麻烦/u,
  /^我想/u,
  /^我需要/u,
  /^我们(?:需要|要)?/u,
  /^需要/u,
  /^要/u,
  /^做到/u,
  /^做(?:一下)?/u,
  /^一下/u,
  /^看看?/u,
  /^看下/u,
  /^如何/u,
  /^怎么/u,
  /^为什么/u,
  /^为何/u,
  /^找出/u,
  /^给出/u,
  /^提供/u,
  /^实现/u,
  /^添加/u,
  /^支持/u,
  /^修复/u,
  /^优化/u,
  /^重构/u,
  /^设计/u,
  /^编写/u,
  /^改一下/u,
  /^改动/u,
  /^兼容/u,
  /^适配/u,
  /^当前软件/u,
  /^当前/u,
  /^现在/u,
  /^把/u,
];

const ZH_TRAILING_FILLERS = [/的$/u, /了$/u, /吗$/u, /呢$/u, /吧$/u, /啊$/u, /呀$/u];

const EN_LEADING_FILLERS = [
  /^please\s+/i,
  /^help me\s+/i,
  /^i want to\s+/i,
  /^i need to\s+/i,
  /^we need to\s+/i,
  /^this project\s+/i,
  /^the project\s+/i,
  /^need to\s+/i,
  /^make\s+/i,
  /^add\s+/i,
  /^fix\s+/i,
  /^implement\s+/i,
  /^support\s+/i,
  /^improve\s+/i,
  /^refactor\s+/i,
  /^design\s+/i,
  /^find\s+/i,
  /^look at\s+/i,
  /^how to\s+/i,
];

const ZH_GENERIC = new Set([
  "任务",
  "问题",
  "方案",
  "项目",
  "会话",
  "新会话",
  "标题",
  "工作",
  "需求",
  "实现",
  "兼容",
  "当前任务",
  "使用",
  "测试一下",
  "测试一下效果",
  "看看",
]);
const EN_GENERIC = new Set([
  "task",
  "issue",
  "problem",
  "work",
  "project",
  "session",
  "new session",
  "title",
  "current task",
]);

/** 判断中间段是否为无具体信息量的通用占位词。 */
export function isGenericSummary(summary, language) {
  const text = normalizeText(summary);
  if (!text) {
    return true;
  }
  const generic = language === "en" ? EN_GENERIC : ZH_GENERIC;
  return generic.has(language === "en" ? text.toLowerCase() : text);
}

/** 判断中间段是否为具体、可读的核心改动描述（用于实施阶段提前定型，避免误杀英文动宾短语）。 */
function isConcreteSummary(summary, language) {
  const text = normalizeText(summary);
  if (!text || isGenericSummary(text, language)) {
    return false;
  }
  if (
    /(?:^|[\s])(?:~?\/|file:\/\/|\/Users\/|\/Applications\/)|\.(?:app|dmg|pkg|zip|tar|gz)\b/iu.test(
      text,
    )
  ) {
    return false;
  }
  if (language === "en") {
    const words = text.split(/\s+/u).filter(Boolean);
    if (words.length > 8 || /[,.!?;:]/u.test(text)) {
      return false;
    }
    return !/^(please|help me|i want|i need|we need|how to|look at)\b/i.test(text);
  }
  if (/[，。；：！？、]/u.test(text) || /[的了吗呢吧啊呀]$/u.test(text)) {
    return false;
  }
  if (/(这个项目|当前软件|帮我|请你|为什么)/u.test(text)) {
    return false;
  }
  const cjk = [...text].filter((character) => /[\u3400-\u9fff]/u.test(character)).length;
  return cjk <= 14;
}

/**
 * 判断本次写入后是否应自动定型并锁定中间段（核心功能改动描述）：
 * 1. 进入实施/交付阶段（非聊天/摸底/调研/排查/方案/待确认/搁置等前期态，涵盖开发中/测试/修复/审查中/生产发布中/生产验收中/已完成等）且中间段为具体改动描述 → 立即提前定型；
 * 2. 达到第 5 轮（turnCount >= SUMMARY_LOCK_MAX_TURNS）且中间段非空 → 硬上限兜底锁定。
 */
export function shouldAutoLockSummary({ status, summary, turnCount = 0, language = "zh" } = {}) {
  const normalizedSummary = normalizeText(summary);
  if (!normalizedSummary) {
    return false;
  }
  const canonicalStatus = validateStatus(status, language) ?? normalizeText(status);
  if (
    canonicalStatus &&
    !isPreImplementationStatus(canonicalStatus, language) &&
    isConcreteSummary(normalizedSummary, language)
  ) {
    return true;
  }
  if (typeof turnCount === "number" && turnCount >= SUMMARY_LOCK_MAX_TURNS) {
    return true;
  }
  return false;
}

/**
 * 合并前判断是否已应锁定中间段：
 * - 已经自动定型锁定；或
 * - 已超过 5 轮收敛窗口（turnCount > SUMMARY_LOCK_MAX_TURNS）且当前已有合法三段标题。
 */
export function shouldLockSummaryBeforeMerge({
  currentTitle = "",
  summaryAutoLocked = false,
  turnCount = 0,
} = {}) {
  if (summaryAutoLocked) {
    return true;
  }
  if (typeof turnCount === "number" && turnCount > SUMMARY_LOCK_MAX_TURNS) {
    const parsed = typeof currentTitle === "string" ? parseTitle(currentTitle) : null;
    if (parsed && normalizeText(parsed.parts[1])) {
      return true;
    }
  }
  return false;
}

const SENSITIVE_PATTERN =
  /(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret|authorization\s*:|bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|密码|密钥|令牌|-----BEGIN [A-Z ]+PRIVATE KEY-----)/iu;

/** 在字节预算内按词或标点边界截断，避免以“的/了/吗”结尾。 */
export function truncateAtBoundary(input, maxBytes, language) {
  let text = normalizeText(input);
  if (!text) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    text = truncateUtf8(text, maxBytes);
    if (language === "en") {
      const lastSpace = text.lastIndexOf(" ");
      if (lastSpace > 0) {
        text = text.slice(0, lastSpace);
      }
    }
    text = text
      .replace(/[\s，。；：！？、,.;:!?、]+$/u, "")
      .replace(/[的了吗呢吧啊呀]+$/u, "")
      .trim();
  }
  return text;
}

function isPathLike(input) {
  const text = normalizeText(input);
  if (!text) {
    return false;
  }
  const slashes = (text.match(/[\/\\]/gu) ?? []).length;
  return (
    slashes >= 2 ||
    /^(?:file:\/\/|~?\/|\/Users\/|\/Applications\/)/u.test(text) ||
    /\.(?:app|dmg|pkg)\b/iu.test(text)
  );
}

function pathTopic(input) {
  const text = normalizeText(input);
  const match = text.match(/(?:file:\/\/)?(?:~|\/)[^\s，。；：！？、,.;:!?]+/u);
  if (!match) {
    const bare = text.match(/([^\/\s]+)\.(?:app|dmg|pkg|zip|tar|gz|json|md|txt|swift|py|js|ts|html|css)\b/iu);
    return bare ? bare[1] : "";
  }
  const value = match[0].replace(/^file:\/\//u, "").replace(/[),.;:]+$/u, "");
  const parts = value.split("/").filter(Boolean);
  if (parts.length === 0) {
    return "";
  }
  let base = parts[parts.length - 1];
  const genericDirs = new Set([
    "Downloads",
    "Desktop",
    "Documents",
    "Applications",
    "Users",
    "tmp",
    "var",
    "private",
  ]);
  if (genericDirs.has(base) && parts.length > 1) {
    base = parts[parts.length - 2];
  }
  return base
    .replace(/\.(?:app|dmg|pkg|zip|tar|gz|json|md|txt|swift|py|js|ts|html|css)$/iu, "")
    .trim();
}

function polishTopic(topic, language) {
  let text = topic
    .replace(/\bt3 code\b/giu, "T3 Code")
    .replace(/\bt3code\b/giu, "T3 Code")
    .replace(/\bantigravity\b/giu, "Antigravity")
    .replace(/\bgemini cli\b/giu, "Gemini CLI")
    .replace(/\bgemini\b/giu, "Gemini")
    .replace(/\bdeepseek harness\b/giu, "DeepSeek Harness")
    .replace(/\bdsh\b/giu, "DSH")
    .replace(/\bagent session titles\b/giu, "Agent Session Titles");
  if (language === "en") {
    text = text.replace(/^[a-z]/u, (character) => character.toUpperCase());
  }
  return text;
}

/** 从单条用户消息提取简短主题，跳过敏感词与纯路径。 */
export function topicFromMessage(input, language, maxBytes) {
  const raw = typeof input === "string" ? input : "";
  if (!raw.trim() || SENSITIVE_PATTERN.test(raw)) {
    return "";
  }
  const clauses = raw
    .split(/\n+/u)
    .flatMap((line) => line.split(language === "en" ? EN_CLAUSE_SPLIT : ZH_CLAUSE_SPLIT))
    .map((part) => stripSeparators(part))
    .filter(Boolean);
  if (clauses.length === 0) {
    return "";
  }
  let clause =
    clauses.find((part) => !isPathLike(part) && !ERROR_LOG_PATTERN.test(part)) ??
    clauses.find((part) => !isPathLike(part)) ??
    clauses[0];
  if (ERROR_LOG_PATTERN.test(clause)) {
    return language === "en" ? "Error troubleshooting" : "报错排查";
  }
  if (isPathLike(clause)) {
    const derived = pathTopic(clause);
    if (derived) {
      return truncateAtBoundary(polishTopic(derived, language), maxBytes, language);
    }
    clause = "";
  }
  if (!clause) {
    return language === "en" ? "Current task" : "当前任务";
  }
  let topic = clause;
  if (language === "en") {
    if (/[\u3400-\u9fff]/u.test(topic)) {
      return "Current task";
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const pattern of EN_LEADING_FILLERS) {
        const next = topic.replace(pattern, "").trim();
        if (next !== topic) {
          topic = next;
          changed = true;
        }
      }
    }
    topic = topic.replace(/^(?:the|a|an)\s+/i, "").trim();
  } else {
    let changed = true;
    while (changed) {
      changed = false;
      for (const pattern of ZH_LEADING_FILLERS) {
        const next = topic.replace(pattern, "").trim();
        if (next !== topic) {
          topic = next;
          changed = true;
        }
      }
    }
    topic = topic.replace(/的/gu, " ").replace(/\s+/gu, " ").trim();
    changed = true;
    while (changed) {
      changed = false;
      for (const pattern of ZH_TRAILING_FILLERS) {
        const next = topic.replace(pattern, "").trim();
        if (next !== topic) {
          topic = next;
          changed = true;
        }
      }
    }
  }
  if (!topic) {
    return language === "en" ? "Current task" : "当前任务";
  }
  const generic = language === "en" ? EN_GENERIC : ZH_GENERIC;
  if (generic.has(language === "en" ? topic.toLowerCase() : topic)) {
    return language === "en" ? "Current task" : "当前任务";
  }
  const polished = polishTopic(topic, language);
  const truncated = truncateAtBoundary(polished, maxBytes, language);
  return truncated || (language === "en" ? "Current task" : "当前任务");
}

/** 判断中间段是否像截断的整句或路径，而非简短摘要。 */
export function looksLikeBadTopic(topic, language) {
  const text = normalizeText(topic);
  if (!text) {
    return true;
  }
  if (
    /(?:^|[\s])(?:~?\/|file:\/\/|\/Users\/|\/Applications\/)|\.(?:app|dmg|pkg|zip|tar|gz)\b/iu.test(
      text,
    )
  ) {
    return true;
  }
  if (language === "en") {
    const words = text.split(/\s+/u).filter(Boolean);
    if (words.length > 8 || /[,.!?;:]/u.test(text)) {
      return true;
    }
    return /^(please|help me|i want|we need|make|fix|implement|add|support|improve|refactor|design|find|look at|how to)\b/i.test(
      text,
    );
  }
  if (/[，。；：！？、]/u.test(text) || /[的了吗呢吧啊呀]$/u.test(text)) {
    return true;
  }
  if (/(这个项目|当前软件|帮我|请你|需要|找出|给出|合理方案|为什么)/u.test(text)) {
    return true;
  }
  const cjk = [...text].filter((character) => /[\u3400-\u9fff]/u.test(character)).length;
  return cjk > 12;
}

/** 从整个会话的用户消息里提取简短摘要。 */
export function summarizeConversation(messages, language, maxBytes) {
  const texts = (Array.isArray(messages) ? messages : [messages])
    .map((item) => (typeof item === "string" ? item : item?.text))
    .filter((text) => typeof text === "string" && text.trim());
  const candidates = [];
  for (const text of texts) {
    const topic = topicFromMessage(text, language, maxBytes);
    if (!topic) {
      continue;
    }
    const generic = language === "en" ? EN_GENERIC : ZH_GENERIC;
    if (generic.has(language === "en" ? topic.toLowerCase() : topic)) {
      continue;
    }
    if (!candidates.some((candidate) => candidate.topic === topic)) {
      candidates.push({ topic, pathDerived: isPathLike(text) });
    }
  }
  if (candidates.length === 0) {
    return language === "en" ? "Current task" : "当前任务";
  }
  const best =
    candidates.find(
      (candidate) => !candidate.pathDerived && !looksLikeBadTopic(candidate.topic, language),
    ) ??
    candidates.find((candidate) => !looksLikeBadTopic(candidate.topic, language)) ??
    candidates[0];
  return best.topic;
}

/** 在字节预算内格式化三段式标题：先裁进展，再裁会话摘要，最后才裁状态。 */
export function fitTitle(parts, language, maxBytes = DEFAULT_MAX_BYTES) {
  if (!Array.isArray(parts) || parts.length !== 3) {
    return "";
  }
  const separator = SEPARATORS[language] ?? SEPARATORS.zh;
  const separatorBytes = Buffer.byteLength(separator, "utf8");
  let [status, summary, progress] = parts.map(normalizeText);
  if (!status || !summary || !progress) {
    return "";
  }
  const total = () =>
    Buffer.byteLength(status, "utf8") +
    Buffer.byteLength(summary, "utf8") +
    Buffer.byteLength(progress, "utf8") +
    2 * separatorBytes;

  if (total() > maxBytes) {
    const available =
      maxBytes - Buffer.byteLength(status, "utf8") - Buffer.byteLength(summary, "utf8") - 2 * separatorBytes;
    progress = truncateAtBoundary(progress, available, language) || truncateUtf8(progress, available).trimEnd();
  }
  if (total() > maxBytes) {
    const available =
      maxBytes - Buffer.byteLength(status, "utf8") - Buffer.byteLength(progress, "utf8") - 2 * separatorBytes;
    summary = truncateAtBoundary(summary, available, language) || truncateUtf8(summary, available).trimEnd();
  }
  if (total() > maxBytes) {
    const available =
      maxBytes - Buffer.byteLength(summary, "utf8") - Buffer.byteLength(progress, "utf8") - 2 * separatorBytes;
    status = truncateUtf8(status, available).trimEnd();
  }
  if (!status || !summary || !progress || total() > maxBytes) {
    return "";
  }
  return [status, summary, progress].join(separator);
}

/** 无提交时的三段式兜底标题。 */
export function fallbackTitle(input, language, maxBytes = DEFAULT_MAX_BYTES) {
  const status = language === "en" ? "Chatting" : "聊天";
  const progress = language === "en" ? "Starting" : "刚开始";
  const separatorBytes = Buffer.byteLength(SEPARATORS[language] ?? SEPARATORS.zh, "utf8");
  const budget = Math.max(
    1,
    maxBytes - Buffer.byteLength(status, "utf8") - Buffer.byteLength(progress, "utf8") - 2 * separatorBytes,
  );
  const messages = Array.isArray(input) ? input : [input];
  const summary =
    summarizeConversation(messages, language, budget) ||
    (language === "en" ? "New session" : "新会话");
  const title = fitTitle([status, summary, progress], language, maxBytes);
  if (title) {
    return title;
  }
  return truncateUtf8(`${status}${SEPARATORS[language] ?? SEPARATORS.zh}${progress}`, maxBytes);
}

/** 比较两个已解析标题，返回发生变化的段名列表。 */
export function diffSegments(left, right) {
  return SEGMENTS.filter((_, index) => left.parts[index] !== right.parts[index]);
}

/**
 * 合并当前标题、段锁和智能体参数，生成最终三段式标题。
 * 中间段采用“核心改动定型”策略：未锁定（含前 5 轮定型窗口内）允许用 summary 修正，定型或人工锁定后保持原值。
 */
export function mergeTitle({
  currentTitle,
  locks = [],
  wholeProtected = false,
  args,
  language,
  maxBytes = DEFAULT_MAX_BYTES,
  messages = [],
  statusMode = DEFAULT_STATUS_MODE,
  customStatuses = [],
}) {
  if (wholeProtected) {
    return { error: "whole" };
  }
  const currentParsed = typeof currentTitle === "string" ? parseTitle(currentTitle) : null;
  const targetLanguage = currentParsed?.language ?? language;
  const input = args !== null && typeof args === "object" ? args : {};
  const summaryInput = normalizeText(input.summary ?? input.initial_request);
  const lockedList = SEGMENTS.filter((segment) => locks.includes(segment));

  if (
    hasSeparator(input.status) ||
    hasSeparator(input.progress) ||
    hasSeparator(input.summary) ||
    hasSeparator(input.initial_request)
  ) {
    return { error: "separator" };
  }

  let status;
  let summary;
  let progress;
  const statusOptions = { statusMode, customStatuses };

  if (currentParsed) {
    status = lockedList.includes("status")
      ? currentParsed.parts[0]
      : validateStatus(input.status, targetLanguage, statusOptions);
    summary = lockedList.includes("initial_request")
      ? currentParsed.parts[1]
      : summaryInput || currentParsed.parts[1];
    progress = lockedList.includes("progress")
      ? currentParsed.parts[2]
      : normalizeText(input.progress);
  } else {
    status = lockedList.includes("status")
      ? normalizeText(input.status)
      : validateStatus(input.status, targetLanguage, statusOptions);
    summary =
      summaryInput ||
      summarizeConversation(messages, targetLanguage, Math.max(1, maxBytes));
    progress = normalizeText(input.progress);
  }

  if (!status) {
    return { error: "status" };
  }
  if (!summary) {
    summary =
      summarizeConversation(messages, targetLanguage, Math.max(1, maxBytes)) ||
      (targetLanguage === "en" ? "New session" : "新会话");
  }
  if (!progress) {
    return { error: "progress" };
  }

  const rawTitle = formatTitle([status, summary, progress], targetLanguage);
  const title = fitTitle([status, summary, progress], targetLanguage, maxBytes);
  if (!title) {
    return { error: "length" };
  }
  return {
    title,
    parts: [status, summary, progress],
    language: targetLanguage,
    locked: lockedList.map((segment) => (segment === "initial_request" ? "summary" : segment)),
    truncated: Boolean(rawTitle && title !== rawTitle),
  };
}
