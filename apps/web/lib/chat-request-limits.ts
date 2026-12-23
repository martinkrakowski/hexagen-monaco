/**
 * Accepted shape of the text sent to the server-side model routes. The bounds
 * sit well above what the in-app callers send.
 */
export const MAX_CHAT_MESSAGES = 200;
export const MAX_CHAT_MESSAGE_CHARS = 200_000;
export const MAX_CHAT_TOTAL_CHARS = 400_000;
export const MAX_EXTRACT_TITLE_CHARS = 500;

const CHAT_ROLES = ["system", "user", "assistant"] as const;

export interface AcceptedChatMessage {
  role: (typeof CHAT_ROLES)[number];
  content: string;
}

export type ChatMessagesCheck =
  | { ok: true; messages: AcceptedChatMessage[] }
  | { ok: false; error: string };

/**
 * Checks each message and keeps only its role and content. A `system` message
 * is accepted only as the first one.
 */
export function checkChatMessages(input: unknown[]): ChatMessagesCheck {
  if (input.length > MAX_CHAT_MESSAGES) {
    return { ok: false, error: "Too many messages." };
  }

  const messages: AcceptedChatMessage[] = [];
  let total = 0;
  for (const [index, entry] of input.entries()) {
    const { role, content } = (entry ?? {}) as {
      role?: unknown;
      content?: unknown;
    };
    const accepted = CHAT_ROLES.find((candidate) => candidate === role);
    if (!accepted || typeof content !== "string") {
      return {
        ok: false,
        error:
          "Each message needs a 'system', 'user' or 'assistant' role and text content.",
      };
    }
    if (accepted === "system" && index > 0) {
      return { ok: false, error: "Only the first message can be 'system'." };
    }
    total += content.length;
    if (
      content.length > MAX_CHAT_MESSAGE_CHARS ||
      total > MAX_CHAT_TOTAL_CHARS
    ) {
      return { ok: false, error: "Messages too large." };
    }
    messages.push({ role: accepted, content });
  }

  return { ok: true, messages };
}
