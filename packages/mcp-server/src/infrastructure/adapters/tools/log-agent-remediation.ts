import type { Grant } from "../../../application/kernel/grant.js";
import { featureReportReply } from "./feature-report-reply.js";
import type { ToolDefinition } from "./tool-definition.js";

export const logAgentRemediationTool: ToolDefinition = {
  name: "hexagen_log_agent_remediation",
  description: "Log an agent remediation action for a feature",
  inputSchema: {
    type: "object",
    properties: {
      feature_id: { type: "string", description: "Feature identifier" },
      agent_id: {
        type: "string",
        description:
          "Agent identifier. Optional: the grant's agent is recorded, and a different value is refused.",
      },
      remediation_content: {
        type: "string",
        description: "Remediation content (markdown)",
      },
      grant: {
        type: "object",
        description:
          'The signed Grant authorizing this call (docs/kernel/GRANT.md). Required: the tool writes at once, so the grant needs mode "write", must name this tool in `tools` and must cover every file written under .reports/<feature_id>/.',
      },
    },
    required: ["feature_id", "remediation_content", "grant"],
  },
  handler: async (args, deps) => {
    const a = args as Record<string, unknown>;
    const result = await deps.logAgentRemediationToolUseCase.execute({
      featureId: a.feature_id as string,
      agentId: a.agent_id as string | undefined,
      remediationContent: a.remediation_content as string,
      grant: a.grant as Grant | undefined,
    });
    return featureReportReply(result, (output) =>
      output.logged ? undefined : (output.error ?? "Unknown error"),
    );
  },
};
