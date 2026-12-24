import { END, START, StateGraph } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { GraphStateAnnotation } from "../state/graph-state";
import { routeAfterError } from "../edges/routing";
import { HUMAN_REVIEW_NODE } from "../nodes/human-review.name";
import { humanReviewNode } from "../nodes/human-review.node";
import { plannerNode } from "../nodes/planner.node";
import { researcherNode } from "../nodes/researcher.node";
import { synthesiserNode } from "../nodes/synthesiser.node";

/**
 * Research-agent example graph: planner decomposes the question, the
 * researcher answers each sub-question in parallel, the synthesiser
 * stitches them into a final answer. Errors at any step propagate via
 * `errorMessage` and exit through the synthesiser (which knows how to
 * render the failure into the final output), keeping the success and
 * failure paths converged on one terminal node.
 *
 *      START
 *        │
 *        ▼
 *      planner
 *        │
 *        ▼
 *     researcher
 *      ╱      ╲
 *   error    continue
 *      ╲      ╱
 *  (human-review)        ← inserted only if LANGGRAPH_HITL_ENABLED=true
 *        │
 *        ▼
 *    synthesiser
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
    .addNode("planner", plannerNode)
    .addNode("researcher", researcherNode)
    .addNode("synthesiser", synthesiserNode);

  if (process.env.LANGGRAPH_HITL_ENABLED === "true") {
    if (("{human_in_loop}" as string) !== "true") {
      throw new Error(
        "LANGGRAPH_HITL_ENABLED=true but this project has no resume route. Re-run the template generator with human_in_loop=true (or unset LANGGRAPH_HITL_ENABLED to disable the interrupt).",
      );
    }
    return builder
      .addNode(HUMAN_REVIEW_NODE, humanReviewNode)
      .addEdge(START, "planner")
      .addEdge("planner", "researcher")
      .addConditionalEdges("researcher", routeAfterError, {
        continue: HUMAN_REVIEW_NODE,
        error: "synthesiser",
      })
      .addEdge(HUMAN_REVIEW_NODE, "synthesiser")
      .addEdge("synthesiser", END)
      .compile({ checkpointer, interruptBefore: [HUMAN_REVIEW_NODE] });
  }

  return builder
    .addEdge(START, "planner")
    .addEdge("planner", "researcher")
    .addConditionalEdges("researcher", routeAfterError, {
      continue: "synthesiser",
      error: "synthesiser",
    })
    .addEdge("synthesiser", END)
    .compile({ checkpointer });
}
