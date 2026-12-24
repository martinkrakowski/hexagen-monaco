import { END, START, StateGraph } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { GraphStateAnnotation } from "../state/graph-state";
import { routeAfterError } from "../edges/routing";
import { HUMAN_REVIEW_NODE } from "../nodes/human-review.name";
import { humanReviewNode } from "../nodes/human-review.node";
import { inputProcessorNode } from "../nodes/input-processor.node";
import { llmCallNode } from "../nodes/llm-call.node";
import { outputFormatterNode } from "../nodes/output-formatter.node";

/**
 * Linear example graph: input-processor → llm-call → output-formatter.
 * Errors short-circuit straight to output-formatter so the failure mode
 * goes through the same exit path as success — keeps the API contract
 * (always returns a string output + steps audit) consistent for callers.
 *
 *      START
 *        │
 *        ▼
 *  input-processor
 *        │
 *        ▼
 *      llm-call
 *      ╱      ╲
 *  error    continue
 *      ╲      ╱
 *   (human-review)        ← inserted only if LANGGRAPH_HITL_ENABLED=true
 *        │
 *        ▼
 *  output-formatter
 *        │
 *        ▼
 *       END
 *
 * The pause is compiled in only when `LANGGRAPH_HITL_ENABLED=true` and the
 * project was generated with `human_in_loop=true`, which emits the resume
 * route. With the variable on and no route, building the graph throws.
 */
export async function buildMainGraph(checkpointer: BaseCheckpointSaver) {
  const builder = new StateGraph(GraphStateAnnotation)
    .addNode("input-processor", inputProcessorNode)
    .addNode("llm-call", llmCallNode)
    .addNode("output-formatter", outputFormatterNode);

  if (process.env.LANGGRAPH_HITL_ENABLED === "true") {
    if (("{human_in_loop}" as string) !== "true") {
      throw new Error(
        "LANGGRAPH_HITL_ENABLED=true but this project has no resume route. Re-run the template generator with human_in_loop=true (or unset LANGGRAPH_HITL_ENABLED to disable the interrupt).",
      );
    }
    return builder
      .addNode(HUMAN_REVIEW_NODE, humanReviewNode)
      .addEdge(START, "input-processor")
      .addEdge("input-processor", "llm-call")
      .addConditionalEdges("llm-call", routeAfterError, {
        continue: HUMAN_REVIEW_NODE,
        error: "output-formatter",
      })
      .addEdge(HUMAN_REVIEW_NODE, "output-formatter")
      .addEdge("output-formatter", END)
      .compile({ checkpointer, interruptBefore: [HUMAN_REVIEW_NODE] });
  }

  return builder
    .addEdge(START, "input-processor")
    .addEdge("input-processor", "llm-call")
    .addConditionalEdges("llm-call", routeAfterError, {
      continue: "output-formatter",
      error: "output-formatter",
    })
    .addEdge("output-formatter", END)
    .compile({ checkpointer });
}
