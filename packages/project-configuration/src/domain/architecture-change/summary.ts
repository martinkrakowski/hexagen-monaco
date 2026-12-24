import type { PeerContextMapping, ProjectSpec } from "../../schema.js";
import type { ArchitectureCommandType } from "./commands.js";

/** One command as the screen shows it. Relations are written by context name. */
export interface ChangeEntry {
  type: ArchitectureCommandType;
  target: string;
  before: string | null;
  after: string | null;
  /** The relations this command removed, with or without a context. */
  removedRelations?: PeerContextMapping[];
  /** How many stored copies one removal took, when more than one. */
  copies?: number;
}

export interface ChangeSummary {
  changes: ChangeEntry[];
  counts: {
    commands: number;
    contextsBefore: number;
    contextsAfter: number;
    contextsRemoved: number;
    /** Pairs of contexts that were related before and are not afterwards. */
    relationsRemoved: number;
  };
  /** True when most of the contexts the project started with are dropped. */
  removesManyContexts: boolean;
}

const pairOf = (m: PeerContextMapping) =>
  JSON.stringify([m.consumerContext, m.providerContext]);

export function summarizeChanges(
  changes: ChangeEntry[],
  before: ProjectSpec,
  after: ProjectSpec,
): ChangeSummary {
  // A stored project may omit a list that has a default.
  const original = before.boundedContexts ?? [];
  const contextsBefore = original.length;
  const kept = new Set(after.boundedContexts.map((c) => c.id));
  const contextsRemoved = original.filter((c) => !kept.has(c.id)).length;
  const related = new Set((after.peerMappings ?? []).map(pairOf));
  return {
    changes,
    counts: {
      commands: changes.length,
      contextsBefore,
      contextsAfter: after.boundedContexts.length,
      contextsRemoved,
      relationsRemoved: new Set(
        (before.peerMappings ?? [])
          .map(pairOf)
          .filter((pair) => !related.has(pair)),
      ).size,
    },
    removesManyContexts: contextsRemoved * 2 > contextsBefore,
  };
}
