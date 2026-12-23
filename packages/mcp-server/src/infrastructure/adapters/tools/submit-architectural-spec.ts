import type { Grant } from "../../../application/kernel/grant.js";
import { featureReportReply } from "./feature-report-reply.js";
import type { ToolDefinition } from "./tool-definition.js";

export const submitArchitecturalSpecTool: ToolDefinition = {
  name: "hexagen_submit_architectural_spec",
  description: "Submit an architectural specification for a feature",
  inputSchema: {
    type: "object",
    properties: {
      feature_id: { type: "string", description: "Feature identifier" },
      spec_content: {
        type: "string",
        description: "Architectural specification content (markdown)",
      },
      grant: {
        type: "object",
        description:
          'The signed Grant authorizing this call (docs/kernel/GRANT.md). Required: the tool writes at once, so the grant needs mode "write", must name this tool in `tools` and must cover every file written under .reports/<feature_id>/.',
      },
    },
    required: ["feature_id", "spec_content", "grant"],
  },
  handler: async (args, deps) => {
    const a = args as Record<string, unknown>;
    const result = await deps.submitArchitecturalSpecToolUseCase.execute({
      featureId: a.feature_id as string,
      specContent: a.spec_content as string,
      grant: a.grant as Grant | undefined,
    });
    return featureReportReply(result, (output) =>
      output.success ? undefined : (output.error ?? "Unknown error"),
    );
  },
};
