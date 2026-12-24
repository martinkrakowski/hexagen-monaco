import type { Result } from "@hexagen/shared";
import type { ByokProvider } from "../value-objects/provider.vo.js";

const MIN_LENGTH = 20;
const MAX_LENGTH = 256;

// OpenAI and Anthropic publish a prefix but no character set or length, so
// these accept any URL-safe body. "sk-" also covers "sk-proj-" and
// "sk-svcacct-". Cohere keys have no prefix.
const PROVIDER_PATTERNS: Record<ByokProvider, RegExp> = {
  openai: /^sk-[A-Za-z0-9_-]+$/,
  anthropic: /^sk-ant-[A-Za-z0-9_-]+$/,
  cohere: /^[A-Za-z0-9]{40}$/,
};

export function validateApiKeyFormat(
  apiKey: string,
  provider: ByokProvider,
): Result<
  void,
  { kind: "invalid_key_format"; message: string; provider: string }
> {
  const refuse = (message: string) => ({
    success: false as const,
    error: { kind: "invalid_key_format" as const, message, provider },
  });

  if (provider === "openai" && apiKey.startsWith("sk-ant-")) {
    return refuse("This looks like an Anthropic key, not an OpenAI key");
  }
  // OpenRouter keys start with "sk-or-v1-", which the OpenAI pattern allows.
  if (provider === "openai" && apiKey.startsWith("sk-or-")) {
    return refuse("This looks like an OpenRouter key, not an OpenAI key");
  }
  if (
    apiKey.length < MIN_LENGTH ||
    apiKey.length > MAX_LENGTH ||
    !PROVIDER_PATTERNS[provider].test(apiKey)
  ) {
    return refuse(`API key does not match expected format for ${provider}`);
  }
  return { success: true, value: undefined };
}
