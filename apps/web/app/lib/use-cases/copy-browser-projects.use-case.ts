import type {
  PersistenceError,
  Result,
  SavedProject,
  SavedProjectsPersistencePort,
} from "@hexagen/shared";
import type { BrowserProjectsAnswer } from "../adapters/browser-projects.adapter";
import type { WriteResult } from "../adapters/http-owner-document.adapter";

/** What the copy needs from the browser. */
export interface BrowserProjectsSource {
  loadProjects(): SavedProject[];
  loadWorkspace(projectId: string): unknown;
  loadAnswer(): BrowserProjectsAnswer;
  saveAnswer(answer: BrowserProjectsAnswer): void;
}

/** The signed-in user's own list on the server, without a browser cache. */
export interface AccountProjects extends Pick<
  SavedProjectsPersistencePort,
  "loadProjects"
> {
  currentOwnerId(): string | null;
}

/** Creates in the list of the named account, whoever is signed in by then. */
export type ProjectsOfAccount = (
  ownerId: string,
) => Pick<SavedProjectsPersistencePort, "createProjectRecord">;

export interface AccountWorkspaces {
  write(
    ownerId: string,
    id: string,
    payload: unknown,
    projectId: string,
    precondition: { createOnly: true },
  ): Promise<WriteResult>;
}

export interface BrowserProjectsOffer {
  readonly ownerId: string;
  readonly projects: readonly SavedProject[];
}

/** Present already is as good as created: the server's copy is kept. */
const isPresent = (result: Result<unknown, PersistenceError>): boolean =>
  result.success || result.error.kind === "Conflict";

/**
 * Copies projects kept in this browser by an earlier version to the signed-in
 * user's account, once and only when the user says so. It only creates: a
 * project or workspace the account already has is never written, and the
 * copies in the browser stay as they are.
 */
export class CopyBrowserProjectsUseCase {
  constructor(
    private readonly browser: BrowserProjectsSource,
    private readonly account: AccountProjects,
    private readonly projectsOf: ProjectsOfAccount,
    private readonly workspaces: AccountWorkspaces,
  ) {}

  /** What to ask the user about, or null when there is nothing to ask. */
  async findOffer(): Promise<BrowserProjectsOffer | null> {
    const stored = this.browser.loadProjects();
    if (stored.length === 0) return null;

    const listed = await this.account.loadProjects();
    const ownerId = this.account.currentOwnerId();
    if (!listed.success || ownerId === null) return null;

    const answer = this.browser.loadAnswer();
    if (answer.declinedBy.includes(ownerId)) return null;
    if (answer.copiedBy !== null && answer.copiedBy !== ownerId) return null;

    const inAccount = new Set(listed.value.map((project) => project.id));
    const projects = stored.filter((project) =>
      answer.copiedBy === ownerId
        ? answer.remaining.includes(project.id)
        : !inAccount.has(project.id),
    );
    return projects.length > 0 ? { ownerId, projects } : null;
  }

  /**
   * Copies the offered projects; returns those that could not be copied. Each
   * stays noted as remaining until it and its workspace are copied, so a page
   * that closes halfway offers the rest again.
   */
  async copy(offer: BrowserProjectsOffer): Promise<readonly SavedProject[]> {
    let remaining = [...offer.projects];
    this.saveRemaining(offer.ownerId, remaining);
    for (const project of offer.projects) {
      if (!(await this.copyOne(offer.ownerId, project))) continue;
      remaining = remaining.filter((other) => other.id !== project.id);
      this.saveRemaining(offer.ownerId, remaining);
    }
    return remaining;
  }

  /** Remembers, for this account in this browser, not to ask again. */
  decline(offer: BrowserProjectsOffer): void {
    const answer = this.browser.loadAnswer();
    this.browser.saveAnswer({
      ...answer,
      declinedBy: [...new Set([...answer.declinedBy, offer.ownerId])],
    });
  }

  private saveRemaining(
    ownerId: string,
    remaining: readonly SavedProject[],
  ): void {
    this.browser.saveAnswer({
      ...this.browser.loadAnswer(),
      copiedBy: ownerId,
      remaining: remaining.map((project) => project.id),
    });
  }

  private async copyOne(
    ownerId: string,
    project: SavedProject,
  ): Promise<boolean> {
    const created = await this.projectsOf(ownerId).createProjectRecord(project);
    if (!isPresent(created)) return false;
    const workspace = this.browser.loadWorkspace(project.id);
    if (workspace === null) return true;
    const written = await this.workspaces.write(
      ownerId,
      project.id,
      workspace,
      project.id,
      { createOnly: true },
    );
    return written.ok || written.reason === "conflict";
  }
}
