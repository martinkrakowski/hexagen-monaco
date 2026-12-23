import type { DirectWriteResult } from "../../../application/kernel/authorise-direct-write.js";
import type { ToolDefinition } from "./tool-definition.js";

type ToolResult = Awaited<ReturnType<ToolDefinition["handler"]>>;

/** The reply of a feature-report tool: the refusal, the failure or the output. */
export function featureReportReply<T>(
  result: DirectWriteResult<T>,
  failure: (output: T) => string | undefined = () => undefined,
): ToolResult {
  if (!result.allowed) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  }
  const reason = failure(result.output);
  if (reason !== undefined) {
    return { isError: true, content: [{ type: "text", text: reason }] };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(result.output, null, 2) }],
  };
}
