import type { Grant } from "../../../application/kernel/grant.js";
import { featureReportReply } from "./feature-report-reply.js";
import type { ToolDefinition } from "./tool-definition.js";

export const initializeFeatureWorktreeTool: ToolDefinition = {
  name: "hexagen_initialize_feature_worktree",
  description: "Initialize a feature worktree with report governance tracking",
  inputSchema: {
    type: "object",
    properties: {
      feature_id: {
        type: "string",
        description: "Feature identifier (kebab-case)",
      },
      grant: {
        type: "object",
        description:
          'The signed Grant authorizing this call (docs/kernel/GRANT.md). Required: the tool writes at once, so the grant needs mode "write", must name this tool in `tools` and must cover every file written under .reports/<feature_id>/.',
      },
    },
    required: ["feature_id", "grant"],
  },
  handler: async (args, deps) => {
    try {
      const a = args as Record<string, unknown>;
      const result = await deps.initializeFeatureWorktreeToolUseCase.execute({
        featureId: a.feature_id as string,
        grant: a.grant as Grant | undefined,
      });
      return featureReportReply(result);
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
