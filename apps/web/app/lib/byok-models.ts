/**
 * The models a user's own key may be used with, and the one taken when a chat
 * names none. A provider without an entry is not available for chat yet, though
 * its key can be saved. Safe to import in the browser.
 *
 * Names from https://developers.openai.com/api/docs/models (2026-12-24).
 */
import type { ByokProvider } from "@hexagen/byok";

export interface ByokChatModels {
  readonly defaultModel: string;
  readonly models: readonly string[];
}

export const BYOK_CHAT_MODELS: Partial<Record<ByokProvider, ByokChatModels>> = {
  openai: {
    defaultModel: "gpt-6-luna",
    models: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.3-astra"],
  },
};
