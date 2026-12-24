import type { ToolDefinition } from "./tool-definition.js";
import { maxRetriesProperty, refuseMaxRetries } from "./max-retries.js";

export const generateTopologyTool: ToolDefinition = {
  name: "hexagen_generate_topology",
  description:
    "Generate bounded context topology from a project description using LLM",
  inputSchema: {
    type: "object",
    properties: {
      description: {
        type: "string",
        description: "Natural language project description",
      },
      max_retries: maxRetriesProperty(),
    },
    required: ["description"],
  },
  handler: async (args, deps, signal) => {
    try {
      const a = args as Record<string, unknown>;
      const refusal = refuseMaxRetries(a.max_retries);
      if (refusal) return refusal;
      const result = await deps.generateTopologyToolUseCase.execute({
        description: a.description as string,
        maxRetries: a.max_retries as number | undefined,
        signal,
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: error instanceof Error ? error.message : String(error),
          },
        ],
      };
    }
  },
};
