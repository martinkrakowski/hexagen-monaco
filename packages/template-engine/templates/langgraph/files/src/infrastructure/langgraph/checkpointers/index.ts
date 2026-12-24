import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { createCheckpointer as createMemoryCheckpointer } from "./memory-checkpointer";

/** The backend chosen at install time: the only other one whose file exists. */
const INSTALLED = "{checkpointing}";

/**
 * Resolve the configured checkpointer at boot. `LANGGRAPH_CHECKPOINTER` may
 * be `memory` or the installed backend. The installed one is imported lazily,
 * so its driver package is loaded only when it is selected. Bundlers and `tsc`
 * resolve a constant import path at build time, so only files that exist are
 * named here; to use another backend, re-run the generator.
 *
 * The cache lives on `globalThis` rather than as a plain module-scoped
 * `let` so Next.js Fast Refresh / HMR (which reloads modules but keeps
 * the process alive) reuses the same connection pool across reloads.
 * The PrismaClient-in-dev pattern, applied here. Without it, every code
 * edit in dev would leak a fresh PostgresSaver / RedisSaver and you'd
 * exhaust the database connection limit within a handful of saves.
 */
const CACHE_KEY = Symbol.for("hexagen.langgraph.checkpointer");

// Cache the *promise* of the checkpointer (not the resolved instance).
// The dynamic import + setup() inside each factory is async, so two
// concurrent first-callers would otherwise both pass the `if` guard,
// both `await import(...)`, and both run setup() — opening duplicate
// connection pools or registering duplicate Redis indexes. Holding the
// in-flight promise serialises them onto one resolution.
type GlobalCache = typeof globalThis & {
  [CACHE_KEY]?: Promise<BaseCheckpointSaver>;
};

async function resolveCheckpointer(): Promise<BaseCheckpointSaver> {
  const choice = (process.env.LANGGRAPH_CHECKPOINTER ?? "memory").toLowerCase();
  if (choice === "memory") return createMemoryCheckpointer();
  if (choice === INSTALLED) {
    const { createCheckpointer } = await import(
      "./{checkpointing}-checkpointer"
    );
    return createCheckpointer();
  }
  // Unknown values must not fall back to memory: that would silently drop
  // persistence for a typo like "postgress".
  throw new Error(
    `LANGGRAPH_CHECKPOINTER="${process.env.LANGGRAPH_CHECKPOINTER}" is not available: this project was generated with "${INSTALLED}". Use "memory" or "${INSTALLED}", or re-run the template generator with the backend you want.`,
  );
}

export function getCheckpointer(): Promise<BaseCheckpointSaver> {
  const g = globalThis as GlobalCache;
  if (g[CACHE_KEY]) return g[CACHE_KEY];
  g[CACHE_KEY] = resolveCheckpointer().catch((err) => {
    // Drop the failed promise so the next caller can retry on a freshly
    // applied env var instead of replaying the original boot-time error.
    delete g[CACHE_KEY];
    throw err;
  });
  return g[CACHE_KEY];
}

/** Test/dev hook: drop the cached checkpointer so the next call resolves fresh. */
export function resetCheckpointerCache(): void {
  const g = globalThis as GlobalCache;
  delete g[CACHE_KEY];
}
