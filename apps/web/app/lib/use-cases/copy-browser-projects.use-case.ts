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
  "loadProjects" | "createProjectRecord"
> {
  currentOwnerId(): string | null;
}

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

  /** Copies the offered projects; returns those that could not be copied. */
  async copy(offer: BrowserProjectsOffer): Promise<readonly SavedProject[]> {
    const failed: SavedProject[] = [];
    for (const project of offer.projects) {
      if (!(await this.copyOne(offer.ownerId, project))) failed.push(project);
    }
    this.browser.saveAnswer({
      ...this.browser.loadAnswer(),
      copiedBy: offer.ownerId,
      remaining: failed.map((project) => project.id),
    });
    return failed;
  }

  /** Remembers, for this account in this browser, not to ask again. */
  decline(offer: BrowserProjectsOffer): void {
    const answer = this.browser.loadAnswer();
    this.browser.saveAnswer({
      ...answer,
      declinedBy: [...new Set([...answer.declinedBy, offer.ownerId])],
    });
  }

  private async copyOne(
    ownerId: string,
    project: SavedProject,
  ): Promise<boolean> {
    if (!isPresent(await this.account.createProjectRecord(project))) {
      return false;
    }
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
