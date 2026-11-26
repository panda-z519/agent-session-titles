/**
 * Antigravity 官方 ConversationService HTTP+JSON 客户端。
 * 严禁在错误信息或日志中输出 ANTIGRAVITY_CSRF_TOKEN。
 */

const DEFAULT_TIMEOUT_MS = 5000;

export function readRuntimeConnection(env = process.env) {
  const address = (env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = (env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  const conversationId = (env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!address || !csrfToken || !conversationId) {
    return null;
  }
  return { address, csrfToken, conversationId };
}

export function isSubagentConversation(conversation) {
  if (!conversation || typeof conversation !== "object") {
    return false;
  }
  const metadata = conversation.metadata;
  if (!metadata || typeof metadata !== "object") {
    return false;
  }
  if (typeof metadata.parentConversationId === "string" && metadata.parentConversationId.trim()) {
    return true;
  }
  if (
    typeof metadata.rootConversationId === "string" &&
    metadata.rootConversationId.trim() &&
    typeof conversation.id === "string" &&
    metadata.rootConversationId !== conversation.id
  ) {
    return true;
  }
  return false;
}

async function callConversationService(
  { address, csrfToken, method, body, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS },
) {
  const url = `http://${address}/product.v1.ConversationService/${method}`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const code = error?.cause?.code || error?.code || "";
    const message = error instanceof Error ? error.message : String(error);
    const wrapped = new Error(`ConversationService/${method} network error (${code || message})`);
    wrapped.code = "SANDBOX_OR_NETWORK";
    throw wrapped;
  }

  const text = await response.text();
  if (!response.ok) {
    const isSandboxBlocked =
      response.status === 403 || /not allowed for HTTP/i.test(text);
    const wrapped = new Error(
      `ConversationService/${method} failed with HTTP ${response.status}`,
    );
    wrapped.code = isSandboxBlocked ? "SANDBOX_OR_NETWORK" : "HTTP_ERROR";
    wrapped.status = response.status;
    throw wrapped;
  }

  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`ConversationService/${method} returned invalid JSON`);
  }
}

export async function getConversation({ address, csrfToken, conversationId, fetchImpl, timeoutMs }) {
  return callConversationService({
    address,
    csrfToken,
    method: "GetConversation",
    body: { conversationId },
    fetchImpl,
    timeoutMs,
  });
}

export async function updateConversationTitle({
  address,
  csrfToken,
  conversationId,
  title,
  fetchImpl,
  timeoutMs,
}) {
  return callConversationService({
    address,
    csrfToken,
    method: "UpdateConversation",
    body: {
      conversationId,
      annotations: { title },
    },
    fetchImpl,
    timeoutMs,
  });
}
