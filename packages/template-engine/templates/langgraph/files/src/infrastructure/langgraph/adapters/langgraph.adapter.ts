import { randomUUID } from "node:crypto";
import type {
  AgentGraphPort,
  GraphConfig,
  GraphEvent,
  GraphInput,
  GraphInvokeResult,
  GraphStateSnapshot,
} from "../../../domain/ports/out/agent-graph.port";
import { getCheckpointer } from "../checkpointers";
import { buildMainGraph } from "../graphs/{graph_type}.graph";
import { HUMAN_REVIEW_NODE } from "../nodes/human-review.name";

/**
 * The only place that touches the LangGraph SDK. Application code goes
 * through `AgentGraphPort`, so if the SDK's API shifts (and it does)
 * only this file needs to update.
 *
 * The compiled graph is memoised because compilation isn't free —
 * StateGraph builds an internal topology each call — and the checkpointer
 * is configured once at module load. The cache lives on `globalThis` so
 * Next.js Fast Refresh / HMR (which re-evaluates this module on edits)
 * doesn't drop the existing compiled-graph + checkpointer connection
 * pool and start a fresh one. Same singleton-across-reloads pattern as
 * the checkpointer factory.
 */
type CompiledGraph = Awaited<ReturnType<typeof buildMainGraph>>;
const COMPILED_KEY = Symbol.for("hexagen.langgraph.compiledGraph");

// Memoise the *Promise* of the compiled graph, not the resolved value.
// If two requests race the cold-start path the resolved-value version
// would let both pass the `if` guard, both call buildMainGraph (and,
// transitively, getCheckpointer's setup() against the same DB) before
// either had cached anything. Caching the in-flight promise serialises
// concurrent first-callers onto the same resolution.
type GlobalCompiledCache = typeof globalThis & {
  [COMPILED_KEY]?: Promise<CompiledGraph>;
};

function compileOnce(): Promise<CompiledGraph> {
  const g = globalThis as GlobalCompiledCache;
  if (g[COMPILED_KEY]) return g[COMPILED_KEY];
  g[COMPILED_KEY] = (async () => {
    try {
      const checkpointer = await getCheckpointer();
      return await buildMainGraph(checkpointer);
    } catch (err) {
      // Drop the failed promise from the cache so the next request can
      // retry instead of always replaying the original boot-time error.
      delete g[COMPILED_KEY];
      throw err;
    }
  })();
  return g[COMPILED_KEY];
}

// Threads with a resume under way, on `globalThis` for the same reason as the
// compiled graph. It holds within one process only.
const RESUMING_KEY = Symbol.for("hexagen.langgraph.resumingThreads");

type GlobalResumingCache = typeof globalThis & {
  [RESUMING_KEY]?: Set<string>;
};

function resumingThreads(): Set<string> {
  return ((globalThis as GlobalResumingCache)[RESUMING_KEY] ??= new Set());
}

export class LangGraphAdapter implements AgentGraphPort {
  async invoke(
    input: GraphInput,
    config?: GraphConfig,
  ): Promise<GraphInvokeResult> {
    const threadId = input.threadId ?? randomUUID();
    try {
      const graph = await compileOnce();
      const result = await graph.invoke(
        { input: input.prompt, threadId },
        {
          configurable: { thread_id: threadId },
          recursionLimit: config?.maxSteps ?? 25,
        },
      );
      if (result.errorMessage) {
        return {
          ok: false,
          error: {
            kind: "node-failed",
            message: result.errorMessage,
          },
        };
      }
      return {
        ok: true,
        value: {
          result: result.output ?? "",
          steps: result.steps ?? [],
          threadId,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          kind: "unknown",
          message: err instanceof Error ? err.message : String(err),
          cause: err,
        },
      };
    }
  }

  async resume(
    threadId: string,
    humanInput: string,
    config?: GraphConfig,
  ): Promise<GraphInvokeResult> {
    // Claimed before the first await, so that of two resumes arriving together
    // only one reads the pause.
    const resuming = resumingThreads();
    if (resuming.has(threadId)) {
      return {
        ok: false,
        error: {
          kind: "invalid-input",
          message: `Thread "${threadId}" is already being resumed`,
        },
      };
    }
    resuming.add(threadId);
    try {
      const graph = await compileOnce();
      const paused = await graph.getState({
        configurable: { thread_id: threadId },
      });
      // Also covers an unknown thread and a thread already resumed.
      if (!paused.next.includes(HUMAN_REVIEW_NODE)) {
        return {
          ok: false,
          error: {
            kind: "invalid-input",
            message: `Thread "${threadId}" is not paused for human review`,
          },
        };
      }
      // Write ONLY humanInput to the paused state, then continue with a
      // `null` input: any other input starts a new run at the first node.
      const next = await graph.updateState(paused.config, { humanInput });
      const result = await graph.invoke(null, {
        ...next,
        recursionLimit: config?.maxSteps ?? 25,
      });
      if (result.errorMessage) {
        return {
          ok: false,
          error: { kind: "node-failed", message: result.errorMessage },
        };
      }
      return {
        ok: true,
        value: {
          result: result.output ?? "",
          steps: result.steps ?? [],
          threadId,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          kind: "unknown",
          message: err instanceof Error ? err.message : String(err),
          cause: err,
        },
      };
    } finally {
      resuming.delete(threadId);
    }
  }

  async *stream(
    input: GraphInput,
    config?: GraphConfig,
  ): AsyncIterable<GraphEvent> {
    const threadId = input.threadId ?? randomUUID();
    const graph = await compileOnce();
    const iter = await graph.stream(
      { input: input.prompt, threadId },
      {
        configurable: { thread_id: threadId },
        recursionLimit: config?.maxSteps ?? 25,
        streamMode: "updates",
      },
    );
    for await (const chunk of iter) {
      // streamMode "updates" yields one entry per node with the partial state
      // diff produced by that node. We forward it as a "node_end" event so
      // SSE consumers can observe progress without coupling to the SDK shape.
      for (const [nodeName, payload] of Object.entries(
        chunk as Record<string, unknown>,
      )) {
        yield { type: "node_end", data: { node: nodeName, update: payload } };
      }
    }
    yield { type: "done", data: { threadId } };
  }

  async getState(threadId: string): Promise<GraphStateSnapshot | null> {
    const graph = await compileOnce();
    const snapshot = await graph.getState({
      configurable: { thread_id: threadId },
    });
    if (!snapshot) return null;
    return {
      threadId,
      values: snapshot.values as Record<string, unknown>,
      next: snapshot.next ?? [],
    };
  }
}

/** Singleton — keep one compiled-graph instance per process. */
export const langGraphAdapter = new LangGraphAdapter();
