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
}

export interface ChangeSummary {
  changes: ChangeEntry[];
  counts: {
    commands: number;
    contextsBefore: number;
    contextsAfter: number;
    contextsRemoved: number;
    relationsRemoved: number;
  };
  /** True when most of the contexts the project started with are dropped. */
  removesManyContexts: boolean;
}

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
  return {
    changes,
    counts: {
      commands: changes.length,
      contextsBefore,
      contextsAfter: after.boundedContexts.length,
      contextsRemoved,
      relationsRemoved: changes.reduce(
        (sum, c) => sum + (c.removedRelations?.length ?? 0),
        0,
      ),
    },
    removesManyContexts: contextsRemoved * 2 > contextsBefore,
  };
}
