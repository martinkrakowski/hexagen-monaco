import type { LoggerPort, SavedProject } from "@hexagen/shared";
import { SAVED_PROJECT_SCHEMA_VERSION } from "@hexagen/shared";
import { normalizeLoadedProjects } from "./idb-saved-projects.adapter";

const PROJECTS_KEY = "hexagen-saved-projects";
const WORKSPACE_KEY_PREFIX = "hexagen-editor-workspace-";
const ANSWER_KEY = "hexagen:browser-projects-answer";

/** What was answered in this browser about the projects it holds. */
export interface BrowserProjectsAnswer {
  /** Accounts that chose not to copy them. */
  readonly declinedBy: readonly string[];
  /** The account they were copied to; no other account is asked after that. */
  readonly copiedBy: string | null;
  /** Ids that account asked for and that could not be copied yet. */
  readonly remaining: readonly string[];
}

const NO_ANSWER: BrowserProjectsAnswer = {
  declinedBy: [],
  copiedBy: null,
  remaining: [],
};

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

/**
 * The projects and editor workspaces an earlier version of the app kept in
 * localStorage. Read-only: nothing here changes or removes them. Only the
 * answer to the question whether to copy them is written.
 */
export class BrowserProjectsAdapter {
  constructor(private readonly logger?: LoggerPort) {}

  loadProjects(): SavedProject[] {
    return normalizeLoadedProjects(readJson(PROJECTS_KEY), this.logger).map(
      (project) => {
        const formState = { ...project.formState } as Record<string, unknown>;
        // Replaced by `githubLink`; never part of a stored project since.
        delete formState.gitHubExport;
        return {
          ...project,
          schemaVersion: SAVED_PROJECT_SCHEMA_VERSION,
          formState: formState as SavedProject["formState"],
        };
      },
    );
  }

  /** The editor workspace of one project, or null when there is none to copy. */
  loadWorkspace(projectId: string): unknown {
    const value = readJson(`${WORKSPACE_KEY_PREFIX}${projectId}`);
    return typeof value === "object" &&
      value !== null &&
      (value as { schemaVersion?: unknown }).schemaVersion === 1
      ? value
      : null;
  }

  loadAnswer(): BrowserProjectsAnswer {
    const value = readJson(ANSWER_KEY);
    if (typeof value !== "object" || value === null) return NO_ANSWER;
    const { declinedBy, copiedBy, remaining } = value as Record<
      string,
      unknown
    >;
    return {
      declinedBy: strings(declinedBy),
      copiedBy: typeof copiedBy === "string" ? copiedBy : null,
      remaining: strings(remaining),
    };
  }

  saveAnswer(answer: BrowserProjectsAnswer): void {
    try {
      localStorage.setItem(ANSWER_KEY, JSON.stringify(answer));
    } catch {
      // Not remembered, so the question may come once more.
    }
  }
}
